"""Project approved household schedules into the existing local scheduler.

The app owns SQLite and edit intents. Platform owns the cloud projection and
admission replies. Only a consumed cloud permit can authorize a shared run.
"""

import asyncio
import hashlib
import json
from collections.abc import Callable, Iterable
from pathlib import Path
from time import monotonic, time
from uuid import UUID, uuid4

from .contracts import Action, Json, ResolveAction, ScheduleController, ScheduleStore
from .errors import Conflict
from .json_files import read_json, write_json
from .shared_rows import merge_rows, rank, shared_home, trusted

# Each computer lets the one before it claim an occurrence first. A start is only sent in its first
# twelve seconds, so the last computer still has time to cover for the others.
CLAIM_STEP = 3
RECEIPT_AGE = 86400
# What the other computers are told of a command. Anything else may have reached the device.
SHARED_OUTCOMES = {
    "verified": "verified",
    "canceled": "rejected",
    "busy": "rejected",
    "offline": "unreachable",
    "unsupported": "unsupported",
    "superseded": "superseded",
}

# Builds the saved form of a schedule from its fields and the devices it commands.
type Normalize = Callable[[Json, list[str]], Json]


def is_schedule(identity: str) -> bool:
    try:
        UUID(identity)
    except ValueError:
        return False
    return True


def schedule_source(store: ScheduleStore, identity: str) -> str:
    state = store.get("settings", "household_schedule_sync") or {}
    if identity in state.get("conflicts", {}):
        return "conflict"
    if identity in state.get("pending", {}):
        return "pending"
    return "shared" if state.get("scope") and identity in state.get("revisions", {}) else "local"


def edit_version(item: Json) -> str:
    # Cloud projections replace local revision IDs. Compare actual editable fields instead.
    value = {k: v for k, v in item.items() if k not in {"cursor", "revision"}}
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def change_schedule(
    store: ScheduleStore,
    identity: str | None,
    expected: str | None,
    mutation: UUID | None,
    values: Json,
    apply: Callable[[], Json],
) -> Json:
    """Keep the creation receipt and the app's own schedule in one SQLite transaction."""
    with store.transaction():
        if identity and expected is not None:
            current = store.get("schedules", identity)
            if not current or edit_version(current) != expected:
                raise Conflict("התזמון השתנה מאז פתיחת המסך. רעננו אותו לפני שמירה נוספת.")
        if not mutation:
            return apply()
        key = f"schedule-create-{mutation}"
        receipt = store.get("settings", key)
        fingerprint = hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()
        if receipt:
            if receipt["fingerprint"] != fingerprint:
                raise Conflict("בקשת השמירה כבר שימשה לתזמון אחר")
            return dict(receipt["result"])
        result = apply()
        # A receipt answers a request that is sent again after a lost answer, which happens within minutes.
        for old, value in store.all("settings").items():
            if old.startswith("schedule-create-") and value.get("at", 0) < time() - RECEIPT_AGE:
                store.remove("settings", old)
        store.put("settings", key, {"fingerprint": fingerprint, "result": result, "at": time()})
        return result


class HouseholdSchedules:
    def __init__(
        self,
        directory: Path,
        store: ScheduleStore,
        controller: ScheduleController,
        normalize: Normalize,
        resolve_action: ResolveAction = dict,
    ) -> None:
        self.store, self.controller = store, controller
        self.normalize, self.resolve_action = normalize, resolve_action
        self.cloud = directory / "household-schedules-cloud.json"
        self.edits = directory / "household-schedules-edits.json"
        self.requests = directory / "household-schedule-requests"

    @property
    def enabled(self) -> bool:
        return shared_home(self.cloud)

    def definition(self, item: Json | None) -> Json | None:
        if item is None:
            return None
        spec = item.get("form", item)
        action = self.resolve_action(item["action"])
        if action is None:
            raise ValueError("Schedule profile is unavailable")
        recurring = spec["kind"] != "once"
        return {
            "name": spec["name"],
            "devices": sorted(set(item["devices"])),
            "cadence": spec["kind"],
            "days": sorted(set(spec["days"])) if recurring else [],
            "time": spec["time"][:5] if recurring else None,
            "end": spec["end"][:5] if spec["kind"] == "range" else None,
            "at": spec["at"] if not recurring else None,
            "action": action,
            "profile": None,
            "enabled": spec["enabled"],
            "pausedUntil": spec.get("paused_until"),
            "skipUtc": item.get("skip") if (item.get("skip") or 0) > time() else None,
        }

    def record(self, value: Json) -> Json:
        form = {
            "name": value["name"],
            "kind": value["cadence"],
            "days": value["days"],
            "time": value["time"],
            "end": value["end"],
            "at": value["at"],
            "action": value["action"],
            "enabled": value["enabled"],
            "paused_until": value["pausedUntil"],
        }
        return {
            **self.normalize(form, value["devices"]),
            "revision": str(uuid4()),
            "cursor": time(),
            "skip": value["skipUtc"],
        }

    @staticmethod
    def current_value(value: Json | None) -> Json | None:
        if value and value.get("skipUtc") and value["skipUtc"] <= time():
            return {**value, "skipUtc": None}
        return value

    def reconcile(self) -> None:
        if not self.enabled:
            return
        projection = read_json(self.cloud, {})
        if not isinstance(projection.get("scope"), str):
            return
        with self.store.transaction():
            state = self.store.get("settings", "household_schedule_sync") or {}
            local = {
                identity: value
                for identity, item in self.store.all("schedules").items()
                if is_schedule(identity) and (value := self.definition(item)) is not None
            }
            # A skip marker is ignored once its scheduled occurrence is in the past.
            merged = merge_rows(state, projection, local, is_schedule, self.current_value)
            if merged is None:
                return
            for identity, value in merged.taken.items():
                if value is None:
                    self.store.remove("schedules", identity)
                else:
                    self.store.put("schedules", identity, self.record(value))
            if state != merged.state:
                self.store.put("settings", "household_schedule_sync", merged.state)
        if read_json(self.edits, {}) != merged.state["pending"]:
            write_json(self.edits, merged.state["pending"])
        if merged.taken or state != merged.state:
            self.controller.changed()

    async def claim(
        self, device: str, stamp: float, action: Action, relevant: Iterable[tuple[Json, str, Action]]
    ) -> tuple[str, float] | None:
        """No permit (including a lost reply) means no physical dispatch."""
        if not self.controller.reachable(device):
            return None
        turn = stamp + CLAIM_STEP * rank(read_json(self.cloud, {}))
        if turn > time():
            await asyncio.sleep(turn - time())
        projection = read_json(self.cloud, {})
        state = self.store.get("settings", "household_schedule_sync") or {}
        if not projection.get("scope") or state.get("scope") != projection["scope"] or not trusted(projection):
            return None
        for receipt, _, _ in relevant:
            identity = receipt["schedule"]
            item = self.store.get("schedules", identity)
            remote = projection["items"].get(identity)
            if (
                not remote
                or identity in state.get("pending", {})
                or self.definition(item) != self.current_value(remote["value"])
            ):
                return None
        self.requests.mkdir(exist_ok=True)
        identity = str(uuid4())
        request = self.requests / f"{identity}.request.json"
        reply = self.requests / f"{identity}.reply.json"
        started = monotonic()
        write_json(
            request,
            {
                "scope": projection["scope"],
                "revision": projection["revision"],
                "device": device,
                "stamp": stamp,
                "action": action,
                "expires": time() + 8,
            },
        )
        try:
            while monotonic() - started < 8:
                result = read_json(reply, None)
                if result is not None:
                    permit = result.get("permit")
                    remaining = result.get("remainingMs", 0) / 1000 - (monotonic() - started)
                    if permit and remaining > 0:
                        return permit, monotonic() + remaining
                    return None
                await asyncio.sleep(0.1)
        finally:
            request.unlink(missing_ok=True)
            reply.unlink(missing_ok=True)
        return None

    def finish(self, permit: str, outcome: str) -> None:
        if self.requests.is_dir():
            write_json(self.requests / f"{permit}.finish.json", {"outcome": SHARED_OUTCOMES.get(outcome, "unknown")})

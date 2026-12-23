"""Project approved household schedules into the existing local scheduler.

The app owns SQLite and edit intents. Platform owns the cloud projection and
admission replies. Only a consumed cloud permit can authorize a shared run.
"""

import asyncio
import json
import os
from copy import deepcopy
from pathlib import Path
from time import monotonic, time
from uuid import UUID, uuid4


def load(path, default):
    try:
        with path.open("rb") as stream:
            body = stream.read(1024 * 1024 + 1)
        if len(body) > 1024 * 1024:
            raise ValueError("Household schedule file exceeds limit")
        return json.loads(body)
    except FileNotFoundError:
        return default


def save(path, value):
    draft = path.with_name(f"{uuid4()}.pending")
    try:
        with draft.open("x", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(draft, path)
    finally:
        draft.unlink(missing_ok=True)


def schedule_source(store, identity):
    state = store.get("settings", "household_schedule_sync") or {}
    if identity in state.get("conflicts", {}):
        return "conflict"
    if identity in state.get("pending", {}):
        return "pending"
    return "shared" if state.get("scope") and identity in state.get("revisions", {}) else "local"


class HouseholdSchedules:
    def __init__(self, directory, store, controller, adapter, normalize, resolve_action=dict):
        self.directory = Path(directory)
        self.store, self.controller = store, controller
        self.adapter, self.normalize, self.resolve_action = adapter, normalize, resolve_action
        self.cloud = self.directory / "household-schedules-cloud.json"
        self.edits = self.directory / "household-schedules-edits.json"
        self.requests = self.directory / "household-schedule-requests"
        self.cluster_state = os.getenv("HOMEHUB_CLUSTER_STATE")

    @property
    def enabled(self):
        if self.cloud.exists():
            return True
        if not self.cluster_state:
            return False
        return any(
            (Path(self.cluster_state) / name).exists()
            for name in ("cluster-replica.json", "cluster-enrollment.json", "cluster-shadow.json")
        )

    def definition(self, item):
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

    def record(self, value):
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
        if self.adapter == "climate":
            form["devices"] = value["devices"]
        return {
            **self.normalize(form, value["devices"]),
            "revision": str(uuid4()),
            "cursor": time(),
            "skip": value["skipUtc"],
        }

    @staticmethod
    def current_value(value):
        if value and value.get("skipUtc") and value["skipUtc"] <= time():
            return {**value, "skipUtc": None}
        return value

    def reconcile(self):
        if not self.enabled:
            return
        projection = load(self.cloud, {})
        if not isinstance(projection.get("scope"), str):
            return
        scope = projection["scope"]
        current = projection["items"]
        processed = projection["processed"]
        changed = False
        with self.store.transaction():
            state = self.store.get("settings", "household_schedule_sync") or {}
            if state.get("scope") not in (None, scope):
                # Never publish a former home's definitions into a new home.
                return
            baseline = deepcopy(state.get("baseline", {}))
            pending = deepcopy(state.get("pending", {}))
            conflicts = deepcopy(state.get("conflicts", {}))
            schedules = self.store.all("schedules")
            for identity in sorted(set(schedules) | set(baseline) | set(current) | set(pending)):
                try:
                    UUID(identity)
                except ValueError:
                    continue
                local = self.definition(schedules.get(identity))
                previous = baseline.get(identity)
                remote = current.get(identity, {"revision": 0, "value": None})
                remote = {**remote, "value": self.current_value(remote["value"])}
                edit = pending.get(identity)
                receipt = processed.get(identity, {})
                # Ignore a skip marker once its scheduled occurrence is in the past.
                if previous and previous.get("skipUtc") and previous["skipUtc"] <= time():
                    previous = {**previous, "skipUtc": None}
                if local != previous and (identity in baseline or local is not None):
                    if edit is None and local == remote["value"]:
                        pass
                    else:
                        pending[identity] = edit = {
                            "value": local,
                            "editId": str(uuid4()),
                            "baseRevision": edit["baseRevision"]
                            if edit
                            else state.get("revisions", {}).get(
                                identity, remote["revision"] if previous is None else 0
                            ),
                            "priorEdit": edit["editId"] if edit else None,
                            "editScope": scope,
                        }
                        conflicts.pop(identity, None)
                if edit and receipt.get("editId") == edit["editId"]:
                    if receipt.get("conflict"):
                        conflicts[identity] = edit["value"]
                    pending.pop(identity, None)
                    edit = None
                if not edit and remote["value"] != local:
                    if remote["value"] is None:
                        self.store.remove("schedules", identity)
                    else:
                        self.store.put("schedules", identity, self.record(remote["value"]))
                    local = remote["value"]
                    changed = True
                baseline[identity] = local
            revisions = {key: row["revision"] for key, row in current.items()}
            next_state = {
                "scope": scope,
                "baseline": baseline,
                "pending": pending,
                "conflicts": conflicts,
                "revisions": revisions,
            }
            if state != next_state:
                self.store.put("settings", "household_schedule_sync", next_state)
                changed = True
        if load(self.edits, {}) != pending:
            save(self.edits, pending)
        if changed:
            self.controller.changed()

    async def claim(self, device, stamp, action, relevant):
        """No permit (including a lost reply) means no physical dispatch."""
        if self.adapter == "climate":
            observed = self.controller.device(device)
            if not observed or observed.get("online") is not True:
                return None
        elif not self.controller.online or not self.controller.device or self.controller.device["id"] != device:
            return None
        projection = load(self.cloud, {})
        state = self.store.get("settings", "household_schedule_sync") or {}
        if (
            not projection.get("scope")
            or state.get("scope") != projection["scope"]
            or abs(time() * 1000 - projection.get("readAt", 0)) > 15000
        ):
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
        save(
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
                result = load(reply, None)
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

    def finish(self, permit, outcome):
        if self.requests.is_dir():
            state = (
                "verified"
                if outcome == "verified"
                else "rejected"
                if outcome in ("canceled", "offline", "unsupported", "busy")
                else "unknown"
            )
            save(self.requests / f"{permit}.finish.json", {"outcome": state})

import asyncio
import logging
from collections import defaultdict
from collections.abc import Callable
from time import monotonic, time
from uuid import uuid4

from local_home.command_state import CommandAttempt, command_outcome, verify_readback
from local_home.contracts import Action, Guard, Json, Report, no_beat

from . import lan
from .models import validate_action
from .store import Store

LOG = logging.getLogger(__name__)
CLEAN_CONFIRM_DELAY = 3


class Controller:
    def __init__(self, store: Store) -> None:
        self.store = store
        self.current: dict[str, Json] = {}
        self.sessions: dict[str, lan.Session] = {}
        self.locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self.generations: dict[str, int] = {}
        self.last_override: dict[str, float] = {}
        self.poll_after: dict[str, float] = {}
        self.failures: defaultdict[str, int] = defaultdict(int)
        self.events: set[asyncio.Event] = set()
        self.io = asyncio.Semaphore(12)
        self.scan_lock = asyncio.Lock()
        self.last_scan: Json | None = None

    def changed(self) -> None:
        for event in self.events:
            event.set()

    def devices(self) -> list[Json]:
        return [device for id in self.store.all("devices") if (device := self.device(id))]

    def device(self, id: str) -> Json | None:
        entry = self.store.get("devices", id)
        if not entry or entry.get("hidden"):
            return None
        live = self.current.get(id, {})
        last: Json = entry.pop("last_state", {})
        state: Json = live["state"] if "state" in live else last
        return {
            "id": id,
            **entry,
            "online": False,
            "state": state,
            "last_seen": entry.get("last_seen"),
            "native_schedules": "unavailable",
            **live,
            "capabilities": sorted(
                key for key in lan.FIELDS if key in state and (key != "temperature" or not state.get("fahrenheit"))
            ),
        }

    async def scan(self, host: str | None = None) -> Json:
        async with self.scan_lock:
            if host:
                id, reply = await lan.discover_at(host)
                candidates = {id: reply}
            else:
                settings = self.store.get("settings", "display") or {}
                candidates = await lan.discover(settings.get("network"))
            discovered = []
            for id, reply in candidates.items():
                async with self.locks[id]:
                    previous = self.store.get("devices", id)
                    if previous and previous.get("hidden") and not host:
                        continue
                    entry = previous or {"name": f"מזגן {id[-4:].upper()}", "area": "", "favorite": False}
                    updated = {
                        **entry,
                        "ip": reply["address"],
                        "version": reply["_version"],
                        "firmware": str(reply.get("ver") or "")[:40],
                        "model": str(reply.get("model") or "")[:40],
                        "hidden": False,
                    }
                    if updated != previous:
                        with self.store.transaction():
                            self.store.put("devices", id, updated)
                        self.sessions.pop(id, None)
                        self.poll_after[id] = 0
                    discovered.append(id)
            self.last_scan = result = {"count": len(discovered), "time": time()}
            self.changed()
        await asyncio.gather(*(self.poll(id) for id in discovered if self.poll_after.get(id, 0) <= monotonic()))
        return result

    def reachable(self, id: str) -> bool:
        device = self.device(id)
        return device is not None and device["online"] is True

    def override(self, id: str) -> int:
        self.generations[id] = self.generations.get(id, 0) + 1
        self.last_override[id] = time()
        return self.generations[id]

    async def read_locked(self, id: str, *, external: bool = True) -> Json:
        device = self.device(id)
        if not device:
            raise ValueError("המזגן אינו רשום")
        session = self.sessions.get(id)
        if not session:
            session = await lan.Session.connect(id, device["ip"], device["version"])
            self.sessions[id] = session
        fields = await session.read()
        state = lan.normalized(fields)
        last_seen = time()
        prior = self.current.get(id, {})
        info = {"online": True, "state": state, "last_seen": last_seen, "version": session.version}
        self.current[id] = info
        self.failures[id] = 0
        self.poll_after[id] = monotonic() + 3
        saved = self.store.get("devices", id)
        if saved is None:
            raise ValueError("המזגן אינו רשום")
        if state != saved.get("last_state") or last_seen - (saved.get("last_seen") or 0) >= 60:
            with self.store.transaction():
                self.store.put("devices", id, {**saved, "last_seen": last_seen, "last_state": state})
        previous_state = prior.get("state") or saved.get("last_state") or {}
        if external and any(
            key in state and key in previous_state and state[key] != previous_state[key]
            for key in (*lan.FIELDS, "unit", "fraction", "sleep_mode")
        ):
            self.override(id)
        if not prior.get("online") or prior.get("state") != state:
            self.changed()
        return fields

    def offline(self, id: str) -> None:
        self.sessions.pop(id, None)
        previous = self.current.get(id, {})
        self.current[id] = {**previous, "online": False}
        self.failures[id] += 1
        self.poll_after[id] = monotonic() + min(45, 3 * 2 ** min(self.failures[id], 4))
        if previous.get("online"):
            self.changed()

    async def poll(self, id: str) -> None:
        async with self.locks[id], self.io:
            if self.poll_after.get(id, 0) > monotonic():
                return
            try:
                await self.read_locked(id)
            except lan.ERRORS:
                self.offline(id)

    async def poll_loop(self, beat: Callable[[], None] = no_beat) -> None:
        while True:
            await asyncio.gather(
                *(self.poll(d["id"]) for d in self.devices() if self.poll_after.get(d["id"], 0) <= monotonic())
            )
            beat()
            await asyncio.sleep(0.5)

    async def discovery_loop(self, beat: Callable[[], None] = no_beat) -> None:
        while True:
            try:
                await self.scan()
            except lan.ERRORS as error:
                LOG.warning("LAN discovery failed: %s", type(error).__name__)
            beat()
            await asyncio.sleep(25 if any(d["online"] is False for d in self.devices()) else 45)

    async def command(
        self, id: str, action: Action, guard: Guard | None = None, *, report: Report | None = None
    ) -> str:
        validate_action(action)
        scheduled = guard is not None
        if guard is None:
            generation = self.override(id)
            guard = lambda: self.generations.get(id) == generation

        async with self.locks[id], self.io:
            if not guard():
                return "canceled"
            if not self.device(id):
                return "unsupported"
            try:
                # Verify the identity before a command if the session needs to be rebound.
                if scheduled or not self.sessions.get(id) or not self.current.get(id, {}).get("online"):
                    await self.read_locked(id, external=scheduled)
            except lan.ERRORS:
                self.offline(id)
                return "offline"
            device = self.device(id)
            if not device or not action.keys() <= set(device["capabilities"]):
                return "unsupported"
            if not guard():
                return "canceled"
            fields = {lan.FIELDS[k][0]: v for k, v in action.items()}
            if "SwhSlp" in fields and "sleep_mode" in device["state"]:
                fields["SlpMod"] = fields["SwhSlp"]
            if "SetTem" in fields and "fraction" in device["state"]:
                fields["TemRec"] = 0
            attempt = CommandAttempt()
            try:
                await attempt.send(lambda: self.sessions[id].write(fields))
            except lan.ERRORS:
                # A lost acknowledgement does not establish whether the write reached the device.
                pass

            def matches_all(reading: Json) -> bool:
                return all(reading.get(key) == value for key, value in fields.items())

            read = lambda: self.read_locked(id, external=False)
            observed = await verify_readback(read, matches_all, delays=(0, 0.35), errors=lan.ERRORS, stop_on_error=True)
            if observed.failed:
                self.offline(id)
            if observed.matched:
                if action.get("clean") == 1:
                    # These controllers can echo AutoClean=1 and then roll it back.
                    settled = await verify_readback(
                        read, matches_all, delays=(CLEAN_CONFIRM_DELAY,), errors=lan.ERRORS, stop_on_error=True
                    )
                    if settled.failed:
                        self.offline(id)
                    if settled.value is not None and settled.value.get("AutoClean") == 0:
                        return "clean_reverted"
                    if not settled.matched:
                        return attempt.finish()
                attempt.verify()
                return attempt.finish()
            reported = observed.value
            if report and reported is not None and "clean" not in action:

                def matches(fields: Action) -> bool:
                    if "sleep" in fields and reported.get("SlpMod", fields["sleep"]) != fields["sleep"]:
                        return False
                    if "temperature" in fields and reported.get("TemRec", 0) != 0:
                        return False
                    return all(reported.get(lan.FIELDS[key][0]) == value for key, value in fields.items())

                report(matches)
            return attempt.finish()

    async def manual(self, id: str, action: Action) -> Json:
        # A refusal from here on would claim that nothing was sent, so validate first.
        validate_action(action)
        receipt_id = str(uuid4())
        receipt = {
            "id": receipt_id,
            "device": id,
            "time": time(),
            "action": action,
            "name": "שליטה ידנית",
            "status": "sending",
        }
        with self.store.transaction():
            self.store.record(receipt_id, receipt)
        try:
            result = await self.command(id, action)
        except Exception:
            # The write may already have left. An error response would read as a refusal.
            LOG.exception("A device command ended without a result")
            result = "unknown"
        with self.store.transaction():
            self.store.record(receipt_id, {**receipt, "status": result})
        self.changed()
        return {"device": id, "status": result, "outcome": command_outcome(result)}

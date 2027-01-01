import asyncio
import logging
from collections import defaultdict
from collections.abc import Awaitable, Callable
from time import monotonic, time
from uuid import uuid4

from local_home.command_state import CommandAttempt, command_outcome, verify_readback
from local_home.contracts import Action, Guard, Json, Report, no_beat

from . import lan
from .models import validate_action
from .store import Store
from .timer_sync import TimerSync

LOG = logging.getLogger(__name__)
CLEAN_CONFIRM_DELAY = 3
# A timer that found its unit unreachable, or the computer asleep, still ends the run within this time.
# Later than that the run may be a new one, so the page tells that the timer did not end it.
TIMER_PATIENCE = 60 * 60
TIMER_RETRY = 20
# In a shared home, a unit that was just turned on gets its constant time after a moment, so that a
# time that was chosen for it on another computer arrives first.
AUTO_OFF_PAUSE = 5
AUTO_OFF_STEP = 15


class Controller:
    def __init__(self, store: Store, timers: TimerSync) -> None:
        self.store = store
        self.timers = timers
        self.current: dict[str, Json] = {}
        self.sessions: dict[str, lan.Session] = {}
        self.locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self.generations: dict[str, int] = {}
        self.last_override: dict[str, float] = {}
        self.poll_after: dict[str, float] = {}
        self.timer_after: dict[str, float] = {}
        self.timer_known: dict[str, float] = {}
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
        for kept in ("timer_canceled", "turned_on"):
            entry.pop(kept, None)
        live = self.current.get(id, {})
        last: Json = entry.pop("last_state", {})
        state: Json = live["state"] if "state" in live else last
        return {
            "id": id,
            "auto_off": 0,
            "off_at": None,
            "timer_failed": False,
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
        started = monotonic()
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
            entry = {**saved, "last_seen": last_seen, "last_state": state}
            if state["power"] == 1:
                decided = saved.get("off_at") is not None or saved.get("timer_canceled")
                if saved.get("auto_off") and not decided and saved.get("last_state", {}).get("power") == 0:
                    # Kept with the reading, so that a restart does not forget a unit that was just turned on.
                    entry["turned_on"] = last_seen
            elif started > self.timer_known.get(id, 0):
                # Only a reading that began after the timer was known here tells that its run ended.
                entry |= {"off_at": None, "timer_canceled": False, "timer_failed": False, "turned_on": None}
            with self.store.transaction():
                self.store.put("devices", id, entry)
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

    async def connected_locked(self, id: str, *, fresh: bool, external: bool) -> bool:
        """Whether the unit answers now. Reads it when asked to, or when it was not reachable before."""
        try:
            if fresh or not self.sessions.get(id) or not self.current.get(id, {}).get("online"):
                await self.read_locked(id, external=external)
        except lan.ERRORS:
            self.offline(id)
            return False
        return True

    async def write_locked(self, id: str, fields: Json) -> CommandAttempt:
        attempt = CommandAttempt()
        try:
            await attempt.send(lambda: self.sessions[id].write(fields))
        except lan.ERRORS:
            # A lost acknowledgement does not establish whether the write reached the device.
            pass
        return attempt

    def keep_timer(self, id: str, off_at: int | None, *, canceled: bool = False, failed: bool = False) -> None:
        self.timer_known[id] = monotonic()
        with self.store.transaction():
            self.store.put(
                "devices",
                id,
                {
                    **(self.store.get("devices", id) or {}),
                    "off_at": off_at,
                    "timer_canceled": canceled,
                    "timer_failed": failed,
                    "turned_on": None,
                },
            )
        self.changed()

    async def set_timer(self, id: str, minutes: int) -> str:
        """Ends the present run after these minutes, and first turns on a unit that is off. Zero cancels the timer."""
        if not self.device(id):
            return "unsupported"
        result = "verified"
        if minutes:
            async with self.locks[id], self.io:
                if not await self.connected_locked(id, fresh=True, external=True):
                    return "offline"
                running = self.current[id]["state"]["power"] == 1
            if not running:
                result = await self.command(id, {"power": 1})
                if result in ("canceled", "unsupported", "offline"):
                    return result
        # After an unknown result the timer is kept too: a reading of a unit that stayed off removes it.
        # A run whose timer was canceled keeps going, also on a unit that has a constant time.
        constant = bool((self.store.get("devices", id) or {}).get("auto_off"))
        self.keep_timer(id, round(time()) + minutes * 60 if minutes else None, canceled=not minutes and constant)
        return result

    async def timer_loop(self, beat: Callable[[], None] = no_beat) -> None:
        while True:
            self.share_timers()
            clock = monotonic()
            ending = []
            for id, entry in self.store.all("devices").items():
                if entry.get("hidden"):
                    continue
                if (off_at := entry.get("off_at")) is not None:
                    if self.timer_after.get(id, 0) <= clock and self.timers.turn(off_at):
                        ending.append(self.end_run(id, off_at))
                elif (turned_on := entry.get("turned_on")) is not None and self.auto_off_due(turned_on):
                    # The constant time may have been removed meanwhile.
                    minutes = entry.get("auto_off")
                    self.keep_timer(id, round(turned_on) + minutes * 60 if minutes else None)
            await asyncio.gather(*ending)
            beat()
            await asyncio.sleep(1)

    def share_timers(self) -> None:
        for id in self.timers.reconcile():
            if id:
                self.timer_known[id] = monotonic()
                self.timer_after.pop(id, None)
            self.changed()

    def auto_off_due(self, turned_on: float) -> bool:
        return not self.timers.shared or self.timers.turn(turned_on + AUTO_OFF_PAUSE, AUTO_OFF_STEP)

    async def end_run(self, id: str, off_at: int) -> None:
        """Turns off a unit whose time has come, unless it was turned off or its timer was changed meanwhile."""

        def due() -> bool:
            return (self.store.get("devices", id) or {}).get("off_at") == off_at

        late = time() - off_at >= TIMER_PATIENCE
        result = "offline" if late else await self.command(id, {"power": 0}, due)
        if result != "verified":
            if not due():
                return
            if not late:
                self.timer_after[id] = monotonic() + TIMER_RETRY
                return
            LOG.warning("A timer did not turn off its unit")
            self.keep_timer(id, None, failed=True)
        self.timer_after.pop(id, None)
        receipt = str(uuid4())
        with self.store.transaction():
            self.store.record(
                receipt,
                {
                    "id": receipt,
                    "device": id,
                    "time": time(),
                    "action": {"power": 0},
                    "name": "טיימר כיבוי",
                    "timer": True,
                    "status": result,
                },
            )
        self.changed()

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
            # Verify the identity before a command if the session needs to be rebound.
            if not await self.connected_locked(id, fresh=scheduled, external=scheduled):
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
            attempt = await self.write_locked(id, fields)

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
        return await self.recorded(id, action, self.command(id, action))

    async def manual_timer(self, id: str, minutes: int) -> Json:
        return await self.recorded(id, {"timer": minutes}, self.set_timer(id, minutes))

    async def recorded(self, id: str, action: Action, sending: Awaitable[str]) -> Json:
        """Keeps a receipt of a manual command from before it is sent until its result is known."""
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
            result = await sending
        except Exception:
            # The write may already have left. An error response would read as a refusal.
            LOG.exception("A device command ended without a result")
            result = "unknown"
        with self.store.transaction():
            self.store.record(receipt_id, {**receipt, "status": result})
        self.changed()
        return {"device": id, "status": result, "outcome": command_outcome(result)}

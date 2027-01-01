import asyncio
import hashlib
import logging
import sqlite3
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any, cast

from aioswitcher.api import Command
from aioswitcher.device import (
    DeviceCategory,
    DeviceState,
    SwitcherBase,
    SwitcherLightBase,
    SwitcherPowerBase,
    SwitcherTimedBase,
)

from energy import Meter
from local_home.command_state import CommandAttempt, verify_readback
from local_home.contracts import Json
from protocol import (
    ISRAEL,
    Counters,
    DeviceApi,
    DeviceError,
    DiscoveryBridge,
    Records,
    next_schedule,
    schedule_records,
    schedule_revision,
    schedule_view,
)
from runs import Change, scheduled, turned_off, turned_off_unseen, turned_on
from schedule_change import ScheduleChange, schedule_write
from store import Store

logger = logging.getLogger(__name__)
STALE_AFTER = 55
SCHEDULE_TTL = 180
TIMED = {DeviceCategory.WATER_HEATER, DeviceCategory.HEATER}
SCHEDULED = {DeviceCategory.WATER_HEATER, DeviceCategory.POWER_PLUG}
SUPPORTED = TIMED | SCHEDULED | {DeviceCategory.LIGHT}
READ_ERRORS = (OSError, TimeoutError, RuntimeError, ValueError, KeyError, IndexError, DeviceError)


@dataclass
class Reading:
    at: float
    source: str
    state: str | None
    watts: int | None
    remaining: str | None
    counters: Counters | None = None


@dataclass
class Live:
    device: SwitcherBase
    seen: float
    reading: Reading
    busy: bool = False
    defer_broadcast: bool = False
    broadcast: Reading | None = None
    tcp: bool | None = None
    tcp_at: float = 0
    schedules: Json | None = None
    auto_seconds: int | None = None
    auto_at: float = 0

    @property
    def category(self) -> DeviceCategory:
        return self.device.device_type.category

    @property
    def controllable(self) -> bool:
        return self.category is not DeviceCategory.LIGHT or len(cast(SwitcherLightBase, self.device).light) == 1


class Control:
    def __init__(
        self,
        store: Store,
        token: str | None = None,
        api_factory: Callable[..., Any] = DeviceApi,
        bridge_factory: Callable[[Callable[[SwitcherBase, Counters | None], None]], Any] = DiscoveryBridge,
    ) -> None:
        self.store, self.token, self.api_factory = store, token, api_factory
        self.live: dict[str, Live] = {}
        self.meter = Meter(store, STALE_AFTER)
        self.bridge = bridge_factory(self.observe)
        self.discovery = "starting"
        self.discovery_restarts = 0
        self.storage_error = False
        self.dirty_devices: set[str] = set()
        self.changed = asyncio.Event()
        self.unexplained: asyncio.Queue[tuple[str, int, Change]] = asyncio.Queue()

    def notify(self) -> None:
        self.changed.set()
        self.changed = asyncio.Event()

    def observe(self, device: SwitcherBase, counters: Counters | None = None) -> None:
        if device.device_type.category not in SUPPORTED:
            return
        uid = hashlib.sha256(f"{device.device_type.name}/{device.device_id}/{device.mac_address}".encode()).hexdigest()[
            :24
        ]
        now = time.monotonic()
        state: str | None = device.device_state.display
        if isinstance(device, SwitcherLightBase):
            state = device.light[0].display if len(device.light) == 1 else None
        reading = Reading(
            now,
            "udp",
            state,
            device.power_consumption if isinstance(device, SwitcherPowerBase) else None,
            device.remaining_time if isinstance(device, SwitcherTimedBase) else None,
            counters,
        )
        live = self.live.get(uid)
        if live is None or live.device.name != device.name or uid in self.dirty_devices:
            try:
                self.store.remember(uid, device.name, device.device_type.value)
                self.dirty_devices.discard(uid)
            except sqlite3.Error:
                self.dirty_devices.add(uid)
                self.storage_failed()
        if live is None:
            live = self.live[uid] = Live(device, now, reading)
            self.record_change(uid, live, reading, None)
        else:
            if live.device.ip_address != device.ip_address:
                live.tcp, live.tcp_at = None, 0
                live.schedules, live.auto_seconds = None, None
            live.device, live.seen, live.broadcast = device, now, reading
            if not live.defer_broadcast:
                self.record_change(uid, live, reading, live.reading)
                live.reading = reading
        # The broadcast is the regular meter stream. Page views and manual TCP refreshes never add samples.
        if isinstance(device, SwitcherPowerBase):
            measured = reading.state == "on" and not live.defer_broadcast and uid not in self.dirty_devices
            self.meter.track_load(uid, reading.watts if measured else None, now)
        if isinstance(device, SwitcherPowerBase) and uid not in self.dirty_devices:
            try:
                self.meter.sample(uid, None if self.live[uid].defer_broadcast else reading.watts, now)
            except sqlite3.Error:
                self.storage_failed()
        self.notify()

    def record_change(self, uid: str, live: Live, reading: Reading, prior: Reading | None) -> None:
        """Keep a change that was not made here. A command of this service has a line of its own."""
        if live.defer_broadcast or reading.state not in ("on", "off") or uid in self.dirty_devices:
            return
        now = time.time()
        followed = prior is not None and prior.state in ("on", "off") and 0 <= reading.at - prior.at < STALE_AFTER
        if prior is not None and followed and prior.state == reading.state:
            return
        try:
            if prior is None or not followed:
                change = self.missed_change(uid, live, reading, prior, now)
            elif reading.state == "on":
                change = turned_on(now, reading.counters)
            else:
                change = turned_off(now, reading.counters, now - (reading.at - prior.at), prior.counters)
            if change is None:
                return
            known = live.schedules is not None and scheduled(live.schedules["items"], change)
            event = self.store.observed(uid, replace(change, cause="schedule") if known else change)
            if not known and change.cause != "unseen" and live.category in SCHEDULED:
                self.unexplained.put_nowait((uid, event, change))
        except sqlite3.Error:
            self.storage_failed()

    def missed_change(self, uid: str, live: Live, reading: Reading, prior: Reading | None, now: float) -> Change | None:
        """What happened while nothing was heard: the service was closed, the computer slept or the network was down."""
        if reading.state == "on":
            change = turned_on(now, reading.counters) if reading.counters else None
            return None if change is None or self.store.turned_on_around(uid, change.at) else change
        last = self.store.last_switch(uid)
        if last is None or last["action"] == "off" or last["result"] == "unverified":
            return None
        seen = now - (reading.at - prior.at) if prior is not None and prior.state == "on" else last["at"]
        return turned_off_unseen(now, reading.counters, last["at"], max(seen, last["at"]))

    async def explain(self) -> None:
        """Compare changes with the schedules of the device, which are read once after such a change."""
        while True:
            uid, event, change = await self.unexplained.get()
            for delay in (0, 2, 10):
                await asyncio.sleep(delay)
                try:
                    plan = await self.schedules(uid)
                except DeviceError:
                    continue
                if plan is not None and scheduled(plan["items"], change):
                    try:
                        self.store.explain(event, "schedule")
                    except sqlite3.Error:
                        self.storage_failed()
                    self.notify()
                break

    def storage_failed(self) -> None:
        if not self.storage_error:
            logger.error("Switcher local storage operation failed")
        self.storage_error = True
        self.notify()

    async def listen(self) -> None:
        delay = 1
        while True:
            started = time.monotonic()
            try:
                await self.bridge.start()
                self.discovery = "listening"
                self.notify()
                # The bridge reports a closed socket only through this attribute.
                while getattr(self.bridge, "listening", True):  # noqa: ASYNC110
                    await asyncio.sleep(5)
                raise RuntimeError("a discovery socket closed")
            except Exception as error:
                self.discovery = "retrying"
                self.discovery_restarts += 1
                logger.warning("Switcher discovery failed (%s). Restarting the listener.", type(error).__name__)
                self.notify()
            finally:
                try:
                    await self.bridge.stop()
                except Exception as error:
                    logger.warning("Could not stop Switcher discovery (%s)", type(error).__name__)
            if time.monotonic() - started > 30:
                delay = 1
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)

    def snapshot(self) -> Json:
        now = time.monotonic()
        devices = self.store.devices()
        for view in devices:
            live = self.live.get(view["id"])
            view.update(
                online=False,
                busy=False,
                state=None,
                watts=None,
                energy=live is None and self.store.has_energy(view["id"]),
                remaining=None,
                power=False,
                timer=False,
                schedules=False,
                auto_shutdown=False,
                auth_required=False,
                age=None,
                reading_age=None,
                tcp=None,
                source=None,
                auto_seconds=None,
                schedule_summary=None,
            )
            if live is None:
                continue
            online = now - max(live.seen, live.tcp_at if live.tcp else 0) < STALE_AFTER
            fresh = online and now - live.reading.at < STALE_AFTER
            auth_required = live.device.token_needed and not self.token
            summary = None
            if live.schedules is not None:
                items = live.schedules["items"]
                stale = not online or time.time() - live.schedules["read_at"] >= SCHEDULE_TTL
                summary = {
                    "active": sum(row["enabled"] for row in items),
                    "stale": stale,
                    "next": None if stale else next_schedule(items, datetime.now(ISRAEL)),
                }
            view.update(
                online=online,
                busy=live.busy,
                state=live.reading.state if fresh else None,
                watts=live.reading.watts if fresh else None,
                energy=isinstance(live.device, SwitcherPowerBase),
                load_seconds=self.meter.load_seconds(view["id"], now) if fresh and live.reading.state == "on" else {},
                remaining=live.reading.remaining if fresh else None,
                power=live.controllable and not auth_required,
                auth_required=bool(auth_required),
                timer=live.category in TIMED and not auth_required,
                schedules=live.category in SCHEDULED and not auth_required,
                auto_shutdown=live.category is DeviceCategory.POWER_PLUG and not auth_required,
                auto_seconds=live.auto_seconds if online and now - live.auto_at < SCHEDULE_TTL else None,
                age=int(now - live.seen),
                reading_age=int(now - live.reading.at),
                tcp=live.tcp if online and now - live.tcp_at < SCHEDULE_TTL else None,
                source=live.reading.source,
                schedule_summary=summary,
            )
        return {
            "discovery": self.discovery,
            "storage_error": self.storage_error,
            "devices": devices,
            "alerts": self.store.history(alerts=True),
        }

    def target(self, uid: str) -> Live:
        live = self.live.get(uid)
        if live is None or time.monotonic() - max(live.seen, live.tcp_at if live.tcp else 0) >= STALE_AFTER:
            raise DeviceError("offline")
        if live.busy:
            raise DeviceError("busy")
        if live.device.token_needed and not self.token:
            raise DeviceError("token")
        return live

    @asynccontextmanager
    async def operation(self, live: Live, *, changes_power: bool = False) -> AsyncIterator[None]:
        live.busy, live.defer_broadcast = True, changes_power
        live.broadcast = None
        self.notify()
        try:
            yield
        finally:
            if changes_power and live.broadcast and live.broadcast.at > live.reading.at:
                live.reading = live.broadcast
            live.busy, live.defer_broadcast = False, False
            self.notify()

    @asynccontextmanager
    async def journal(self, uid: str, action: str) -> AsyncIterator[CommandAttempt]:
        try:
            event = self.store.begin(uid, action)
        except sqlite3.Error as error:
            self.storage_failed()
            raise DeviceError("storage_unavailable", 503) from error
        outcome = CommandAttempt()
        try:
            yield outcome
        finally:
            try:
                self.store.finish(event, outcome.finish())
            except sqlite3.Error:
                self.storage_failed()

    async def call(self, live: Live, method: str, *args: Any) -> Any:
        device = live.device
        entered = False
        try:
            async with (
                asyncio.timeout(3),
                self.api_factory(
                    device.device_type, device.ip_address, device.device_id, device.device_key, self.token
                ) as api,
            ):
                entered = True
                result = await getattr(api, method)(*args)
                if not result.successful:
                    raise DeviceError("no_response", 502)
            if live.device.ip_address != device.ip_address:
                raise DeviceError("address_changed", 502)
        except READ_ERRORS as error:
            if live.device.ip_address == device.ip_address:
                live.tcp, live.tcp_at = False, time.monotonic()
            if not entered:
                raise DeviceError("not_sent", 502) from error
            raise
        live.tcp, live.tcp_at = True, time.monotonic()
        return result

    async def read_state(self, live: Live) -> Reading:
        method = {DeviceCategory.LIGHT: "get_light_state", DeviceCategory.HEATER: "get_heater_state"}.get(
            live.category, "get_state"
        )
        state = await self.call(live, method)
        reading = Reading(
            time.monotonic(),
            "tcp",
            state.state.display,
            getattr(state, "power_consumption", None),
            getattr(state, "time_left", None) if live.category in TIMED else None,
            reply_counters(state) if live.category in SCHEDULED else None,
        )
        if not live.defer_broadcast:
            for uid, candidate in self.live.items():
                if candidate is live:
                    self.record_change(uid, live, reading, live.reading)
                    break
        live.reading = reading
        if live.category is DeviceCategory.POWER_PLUG:
            with suppress(ValueError, AttributeError):
                live.auto_seconds = duration_seconds(state.auto_shutdown)
                live.auto_at = reading.at
        return reading

    async def refresh(self, uid: str) -> Json:
        live = self.target(uid)
        if not live.controllable:
            raise DeviceError("unsupported")
        async with self.operation(live):
            for delay in (0, 0.25):
                await asyncio.sleep(delay)
                try:
                    reading = await self.read_state(live)
                    return {"state": reading.state, "watts": reading.watts, "remaining": reading.remaining}
                except READ_ERRORS:
                    continue
            raise DeviceError("state_read", 502)

    async def power(self, uid: str, on: bool, minutes: int | None = None) -> str:
        live = self.target(uid)
        if not live.controllable or (minutes and live.category not in TIMED):
            raise DeviceError("unsupported")
        action = "timer" if minutes else ("on" if on else "off")
        desired = DeviceState.ON if on else DeviceState.OFF
        async with self.operation(live, changes_power=True), self.journal(uid, action) as outcome:
            # Clear a pre-command value before awaiting a potentially delivered write.
            live.reading = Reading(time.monotonic(), "unknown", None, None, None)
            method, args = (
                ("set_light", (desired, 0))
                if live.category is DeviceCategory.LIGHT
                else ("control_device", (Command.ON if on else Command.OFF, minutes or 0))
            )
            await self.write_once(live, method, args, outcome)
            observed = await verify_readback(
                lambda: self.read_state(live),
                lambda reading: (
                    reading.state == desired.display and (not minutes or timer_matches(reading.remaining, minutes))
                ),
                delays=(0.2, 0.5),
                errors=READ_ERRORS,
            )
            if observed.matched:
                outcome.verify()
            return outcome.finish()

    async def write_once(self, live: Live, method: str, args: tuple[Any, ...], outcome: CommandAttempt) -> None:
        try:
            await outcome.send(lambda: self.call(live, method, *args))
        except DeviceError as error:
            if error.code in {"not_sent", "device_rejected"}:
                outcome.reject()
        except READ_ERRORS:
            pass

    async def read_auto_shutdown(self, live: Live) -> int:
        reported = await self.call(live, "get_state")
        live.auto_seconds = duration_seconds(reported.auto_shutdown)
        live.auto_at = time.monotonic()
        return live.auto_seconds

    async def confirmed_auto_shutdown(self, live: Live) -> int:
        try:
            return await self.read_auto_shutdown(live)
        except READ_ERRORS as error:
            raise DeviceError("auto_shutdown_read", 502) from error

    def plug(self, uid: str) -> Live:
        live = self.target(uid)
        if live.category is not DeviceCategory.POWER_PLUG:
            raise DeviceError("unsupported")
        return live

    async def auto_shutdown(self, uid: str) -> Json:
        live = self.plug(uid)
        async with self.operation(live):
            return {"seconds": await self.confirmed_auto_shutdown(live)}

    async def set_auto_shutdown(self, uid: str, minutes: int, expected: int) -> Json:
        live = self.plug(uid)
        async with self.operation(live):
            address = live.device.ip_address
            before = await self.confirmed_auto_shutdown(live)
            if before != expected or live.device.ip_address != address:
                raise DeviceError("auto_shutdown_changed")
            if before == minutes * 60:
                return {"result": "verified", "seconds": before}
            async with self.journal(uid, "auto_shutdown_set" if minutes else "auto_shutdown_disable") as outcome:
                live.auto_seconds = None
                await self.write_once(live, "set_plug_auto_shutdown", (minutes,), outcome)
                observed = await verify_readback(
                    lambda: self.read_auto_shutdown(live),
                    lambda seconds: seconds == minutes * 60,
                    delays=(0.2, 0.5),
                    errors=READ_ERRORS,
                )
                if observed.matched:
                    outcome.verify()
                return {"result": outcome.finish(), "seconds": live.auto_seconds}

    async def read_schedules(self, live: Live) -> Records:
        try:
            records = schedule_records(await self.call(live, "get_schedules"))
            live.schedules = {
                "items": [schedule_view(records[slot]) for slot in sorted(records, key=int)],
                "revision": schedule_revision(records),
                "read_at": time.time(),
            }
            return records
        except READ_ERRORS as error:
            raise DeviceError("schedule_read", 502) from error

    def scheduled(self, uid: str) -> Live:
        live = self.target(uid)
        if live.category not in SCHEDULED:
            raise DeviceError("unsupported")
        return live

    async def schedules(self, uid: str) -> Json | None:
        live = self.scheduled(uid)
        async with self.operation(live):
            await self.read_schedules(live)
            return live.schedules

    async def change_schedule(self, uid: str, expected: str, change: ScheduleChange) -> str:
        live = self.scheduled(uid)
        async with self.operation(live):
            address = live.device.ip_address
            before = await self.read_schedules(live)
            if schedule_revision(before) != expected or live.device.ip_address != address:
                raise DeviceError("schedule_changed")
            write = schedule_write(before, change, live.category, datetime.now(ISRAEL).date())
            if write.wanted == before:
                return "verified"
            async with self.journal(uid, write.action) as outcome:
                live.schedules = None
                await self.write_once(live, write.method, write.arguments, outcome)
                try:
                    if write.carried_out(before, await self.read_schedules(live)):
                        outcome.verify()
                except READ_ERRORS:
                    pass
                return outcome.finish()


def duration_seconds(value: str) -> int:
    hours, minutes, seconds = map(int, value.split(":"))
    if hours < 0 or not 0 <= minutes < 60 or not 0 <= seconds < 60:
        raise ValueError("invalid device duration")
    return 3600 * hours + 60 * minutes + seconds


def reply_counters(state: Any) -> Counters | None:
    try:
        return Counters(*(duration_seconds(value) for value in (state.time_left, state.time_on, state.auto_shutdown)))
    except (AttributeError, ValueError):
        return None


def timer_matches(value: str | None, minutes: int) -> bool:
    if not value:
        return False
    try:
        remaining = duration_seconds(value)
    except ValueError:
        return False
    return max(1, minutes * 60 - 15) <= remaining <= minutes * 60

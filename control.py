import asyncio
import hashlib
import json
import logging
import time
from binascii import hexlify
from dataclasses import dataclass

from aioswitcher.api import Command, SwitcherApi
from aioswitcher.bridge import SwitcherBridge
from aioswitcher.device import DeviceCategory, DeviceState, SwitcherBase, SwitcherPowerBase, SwitcherTimedBase
from aioswitcher.schedule import Days
from aioswitcher.schedule.parser import ScheduleParser

logger = logging.getLogger(__name__)
STALE_AFTER = 55
TIMED = {DeviceCategory.WATER_HEATER, DeviceCategory.HEATER}
SCHEDULED = {DeviceCategory.WATER_HEATER, DeviceCategory.POWER_PLUG}
SUPPORTED = TIMED | SCHEDULED | {DeviceCategory.LIGHT}
TRANSPORT_ERRORS = (OSError, TimeoutError, RuntimeError, ValueError, KeyError, IndexError)


class DeviceError(Exception):
    def __init__(self, code, status=409):
        self.code, self.status = code, status


@dataclass
class Live:
    device: SwitcherBase
    seen: float
    state: str | None
    watts: int | None
    remaining: str | None
    busy: bool = False


def serialize_schedules(response):
    # The upstream list omits the enabled bit. Reuse its parser and the same
    # record boundaries to expose it without guessing from the recurrence.
    data = response.unparsed_response
    if not response.successful or len(data) < 49 or (len(data) - 49) % 16:
        raise DeviceError("schedule_read", 502)
    payload = hexlify(data)[90:-8]
    enabled = {}
    for offset in range(0, len(payload), 32):
        entry = ScheduleParser(payload[offset:offset + 32])
        enabled[entry.get_id()] = entry.is_enabled()
    if len(enabled) != len(response.schedules):
        raise DeviceError("schedule_read", 502)
    return [
        {"id": item.schedule_id, "start": item.start_time, "end": item.end_time,
         "days": sorted(day.weekday for day in item.days), "enabled": enabled[item.schedule_id]}
        for item in sorted(response.schedules, key=lambda item: int(item.schedule_id))
    ]


def revision(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()[:24]


class Control:
    def __init__(self, store, token=None, api_factory=SwitcherApi, bridge_factory=SwitcherBridge):
        self.store, self.token, self.api_factory = store, token, api_factory
        self.live = {}
        self.bridge = bridge_factory(self.observe)
        self.discovery = "starting"
        self.changed = asyncio.Event()

    def notify(self):
        self.changed.set()
        self.changed = asyncio.Event()

    def observe(self, device):
        if device.device_type.category not in SUPPORTED:
            return
        uid = hashlib.sha256(f"{device.device_type.name}/{device.device_id}/{device.mac_address}".encode()).hexdigest()[:24]
        now = time.monotonic()
        state = device.device_state.display
        if device.device_type.category is DeviceCategory.LIGHT:
            state = device.light[0].display if len(device.light) == 1 else None
        watts = device.power_consumption if isinstance(device, SwitcherPowerBase) else None
        remaining = device.remaining_time if isinstance(device, SwitcherTimedBase) else None
        entry = self.live.get(uid)
        if entry is None:
            self.store.remember(uid, device.name, device.device_type.value)
            self.live[uid] = Live(device, now, state, watts, remaining)
        else:
            if entry.device.name != device.name:
                self.store.remember(uid, device.name, device.device_type.value)
            entry.device, entry.seen = device, now
            if not entry.busy:
                entry.state, entry.watts, entry.remaining = state, watts, remaining
        self.notify()

    async def listen(self):
        try:
            while True:
                try:
                    await self.bridge.start()
                except OSError:
                    self.discovery = "error"
                    self.notify()
                    logger.warning("Switcher discovery could not bind UDP sockets")
                    await self.bridge.stop()
                    await asyncio.sleep(10)
                    continue
                self.discovery = "listening"
                self.notify()
                await asyncio.Future()
        finally:
            await self.bridge.stop()

    def snapshot(self):
        now = time.monotonic()
        devices = self.store.devices()
        for view in devices:
            live = self.live.get(view["id"])
            view.update(online=False, busy=False, state=None, watts=None, remaining=None,
                        power=False, timer=False, schedules=False, auth_required=False, age=None)
            if live is None:
                continue
            online = now - live.seen < STALE_AFTER
            device = live.device
            category = device.device_type.category
            auth_required = device.token_needed and not self.token
            controllable = category is not DeviceCategory.LIGHT or len(device.light) == 1
            view.update(online=online, busy=live.busy, state=live.state if online else None,
                        watts=live.watts if online else None, remaining=live.remaining if online else None,
                        power=controllable and not auth_required, auth_required=bool(auth_required),
                        timer=category in TIMED and not auth_required,
                        schedules=category in SCHEDULED and not auth_required,
                        age=int(now - live.seen))
        return {"discovery": self.discovery, "devices": devices}

    def target(self, uid):
        live = self.live.get(uid)
        if live is None or time.monotonic() - live.seen >= STALE_AFTER:
            raise DeviceError("offline")
        if live.busy:
            raise DeviceError("busy")
        if live.device.token_needed and not self.token:
            raise DeviceError("token")
        return live

    async def call(self, live, method, *args):
        device = live.device
        async with asyncio.timeout(3), self.api_factory(
            device.device_type, device.ip_address, device.device_id, device.device_key, self.token
        ) as api:
            result = await getattr(api, method)(*args)
            if not result.successful:
                raise DeviceError("no_response", 502)
            return result

    async def power(self, uid, on, minutes=None):
        live = self.target(uid)
        device = live.device
        category = device.device_type.category
        light = category is DeviceCategory.LIGHT
        if (light and len(device.light) != 1) or (minutes and category not in TIMED):
            raise DeviceError("unsupported")
        live.busy = True
        self.notify()
        action = "timer" if minutes else ("on" if on else "off")
        result = "unverified"
        command = DeviceState.ON if on else DeviceState.OFF
        try:
            try:
                if light:
                    await self.call(live, "set_light", command, 0)
                else:
                    await self.call(live, "control_device", Command.ON if on else Command.OFF, minutes or 0)
            except (*TRANSPORT_ERRORS, DeviceError):
                # A response can be lost after delivery. Confirm by reading, with no write retry.
                pass
            method = "get_light_state" if light else (
                "get_heater_state" if category is DeviceCategory.HEATER else "get_state"
            )
            live.state = None
            live.watts = live.remaining = None
            for delay in (0.2, 0.5):
                await asyncio.sleep(delay)
                try:
                    state = await self.call(live, method)
                except (*TRANSPORT_ERRORS, DeviceError):
                    continue
                live.state = state.state.display
                live.watts = getattr(state, "power_consumption", None)
                live.remaining = getattr(state, "time_left", None) if category in TIMED else None
                live.seen = time.monotonic()
                timer_verified = not minutes or timer_matches(live.remaining, minutes)
                if state.state is command and timer_verified:
                    result = "verified"
                    break
            return result
        finally:
            live.busy = False
            self.store.record(uid, action, result)
            self.notify()

    async def schedules(self, uid, expected=None, new=None, delete=None):
        live = self.target(uid)
        if live.device.device_type.category not in SCHEDULED:
            raise DeviceError("unsupported")
        live.busy = True
        self.notify()
        try:
            try:
                before = serialize_schedules(await self.call(live, "get_schedules"))
            except (*TRANSPORT_ERRORS, DeviceError) as error:
                raise DeviceError("schedule_read", 502) from error
            if expected is None:
                return {"items": before, "revision": revision(before)}
            if revision(before) != expected:
                raise DeviceError("schedule_changed")
            if new and any(all(row[key] == value for key, value in new.items()) for row in before):
                raise DeviceError("schedule_duplicate")
            if delete is not None and not any(row["id"] == delete for row in before):
                raise DeviceError("schedule_changed")
            result = "unverified"
            try:
                if new:
                    days = {day for day in Days if day.weekday in new["days"]}
                    await self.call(live, "create_schedule", new["start"], new["end"], days)
                else:
                    await self.call(live, "delete_schedule", f"{int(delete):x}")
            except (*TRANSPORT_ERRORS, DeviceError):
                pass
            try:
                after = serialize_schedules(await self.call(live, "get_schedules"))
                if new:
                    added = [row.copy() for row in after if row["id"] not in {item["id"] for item in before}]
                    for row in added:
                        row.pop("id")
                    if added == [new] and all(row in after for row in before):
                        result = "verified"
                elif after == [row for row in before if row["id"] != delete]:
                    result = "verified"
            except (*TRANSPORT_ERRORS, DeviceError):
                pass
            self.store.record(uid, "schedule_add" if new else "schedule_delete", result)
            return result
        finally:
            live.busy = False
            self.notify()


def timer_matches(value, minutes):
    if not value:
        return False
    try:
        hours, mins, seconds = map(int, value.split(":"))
    except ValueError:
        return False
    remaining = 3600 * hours + 60 * mins + seconds
    return max(1, minutes * 60 - 15) <= remaining <= minutes * 60

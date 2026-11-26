import asyncio
import hashlib
import json
import logging
import time
from binascii import hexlify
from dataclasses import dataclass

from aioswitcher.api import Command, SwitcherApi, packets
from aioswitcher.api.messages import SwitcherBaseResponse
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
UPDATE_SCHEDULE_PACKET = (
    "fef0630002320102" + packets.REQUEST_FORMAT_TYPE1 + "{}" + packets.PAD_72_ZEROS + "00070c00{}"
)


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


def schedule_records(response):
    data = response.unparsed_response
    if not response.successful or len(data) < 49 or (len(data) - 49) % 16:
        raise DeviceError("schedule_read", 502)
    payload = data[45:-4]
    records = {str(payload[offset]): payload[offset:offset + 16] for offset in range(0, len(payload), 16)}
    if len(records) * 16 != len(payload) or records.keys() != {item.schedule_id for item in response.schedules}:
        raise DeviceError("schedule_read", 502)
    return records


def serialize_schedules(response):
    # The upstream list omits the enabled bit.
    records = schedule_records(response)
    return [
        {"id": item.schedule_id, "start": item.start_time, "end": item.end_time,
         "days": sorted(day.weekday for day in item.days),
         "enabled": ScheduleParser(hexlify(records[item.schedule_id])).is_enabled()}
        for item in sorted(response.schedules, key=lambda item: int(item.schedule_id))
    ]


def revision(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()[:24]


class DeviceApi(SwitcherApi):
    async def set_schedule_enabled(self, record, enabled):
        # 0x07 updates a slot in place. Preserve the day, recurrence and timestamps
        # byte for byte, including the date of a one-time schedule.
        timestamp, login = await self._login()
        if not login.successful:
            return login
        data = record[:1] + bytes([enabled]) + record[2:12]
        packet = UPDATE_SCHEDULE_PACKET.format(login.session_id, timestamp, self._device_id, data.hex())
        return SwitcherBaseResponse(await self._send_packet("update schedule", packet))

    async def set_plug_auto_shutdown(self, minutes):
        # The Power Plug accepts shorter durations and zero even though the
        # upstream encoder restricts this command to 1–24 hours.
        timestamp, login = await self._login()
        if not login.successful:
            return login
        seconds = (minutes * 60).to_bytes(4, "little").hex()
        packet = packets.SET_AUTO_OFF_SET_PACKET.format(login.session_id, timestamp, self._device_id, seconds)
        return SwitcherBaseResponse(await self._send_packet("set auto shutdown", packet))


class Control:
    def __init__(self, store, token=None, api_factory=DeviceApi, bridge_factory=SwitcherBridge):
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
                        power=False, timer=False, schedules=False, auto_shutdown=False, auth_required=False, age=None)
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
                        auto_shutdown=category is DeviceCategory.POWER_PLUG and not auth_required,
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

    async def auto_shutdown(self, uid, minutes=None, expected=None):
        live = self.target(uid)
        if live.device.device_type.category is not DeviceCategory.POWER_PLUG:
            raise DeviceError("unsupported")
        live.busy = True
        self.notify()

        async def read():
            reported = await self.call(live, "get_state")
            return duration_seconds(reported.auto_shutdown)

        try:
            try:
                before = await read()
            except (*TRANSPORT_ERRORS, DeviceError) as error:
                raise DeviceError("auto_shutdown_read", 502) from error
            if minutes is None:
                return {"seconds": before}
            if before != expected:
                raise DeviceError("auto_shutdown_changed")
            if before == minutes * 60:
                return {"result": "verified", "seconds": before}

            try:
                await self.call(live, "set_plug_auto_shutdown", minutes)
            except (*TRANSPORT_ERRORS, DeviceError):
                pass
            after = None
            for delay in (0.2, 0.5):
                await asyncio.sleep(delay)
                try:
                    after = await read()
                except (*TRANSPORT_ERRORS, DeviceError):
                    continue
                if after == minutes * 60:
                    break
            result = "verified" if after == minutes * 60 else "unverified"
            self.store.record(uid, "auto_shutdown_set" if minutes else "auto_shutdown_disable", result)
            return {"result": result, "seconds": after}
        finally:
            live.busy = False
            self.notify()

    async def schedules(self, uid, expected=None, new=None, delete=None, toggle=None):
        live = self.target(uid)
        if live.device.device_type.category not in SCHEDULED:
            raise DeviceError("unsupported")
        live.busy = True
        self.notify()
        try:
            try:
                response = await self.call(live, "get_schedules")
                before = serialize_schedules(response)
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
            if toggle is not None:
                slot, enabled = toggle
                row = next((item for item in before if item["id"] == slot), None)
                if row is None:
                    raise DeviceError("schedule_changed")
                if row["enabled"] == enabled:
                    return "verified"
                record = schedule_records(response)[slot]
                action = "schedule_enable" if enabled else "schedule_disable"
            else:
                action = "schedule_add" if new else "schedule_delete"
            result = "unverified"
            try:
                if new:
                    days = {day for day in Days if day.weekday in new["days"]}
                    await self.call(live, "create_schedule", new["start"], new["end"], days)
                elif toggle is not None:
                    await self.call(live, "set_schedule_enabled", record, enabled)
                else:
                    await self.call(live, "delete_schedule", f"{int(delete):x}")
            except (*TRANSPORT_ERRORS, DeviceError):
                pass
            try:
                readback = await self.call(live, "get_schedules")
                after = serialize_schedules(readback)
                if new:
                    added = [row.copy() for row in after if row["id"] not in {item["id"] for item in before}]
                    for row in added:
                        row.pop("id")
                    if added == [new] and all(row in after for row in before):
                        result = "verified"
                elif toggle is not None:
                    wanted = [{**item, "enabled": enabled} if item["id"] == slot else item for item in before]
                    updated = schedule_records(readback).get(slot, b"")
                    if after == wanted and updated[2:12] == record[2:12]:
                        result = "verified"
                elif after == [row for row in before if row["id"] != delete]:
                    result = "verified"
            except (*TRANSPORT_ERRORS, DeviceError):
                pass
            self.store.record(uid, action, result)
            return result
        finally:
            live.busy = False
            self.notify()


def duration_seconds(value):
    hours, minutes, seconds = map(int, value.split(":"))
    if hours < 0 or not 0 <= minutes < 60 or not 0 <= seconds < 60:
        raise ValueError("invalid device duration")
    return 3600 * hours + 60 * minutes + seconds


def timer_matches(value, minutes):
    if not value:
        return False
    try:
        remaining = duration_seconds(value)
    except ValueError:
        return False
    return max(1, minutes * 60 - 15) <= remaining <= minutes * 60

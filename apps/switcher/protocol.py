"""Adapters for the pinned aioswitcher packet format."""

import hashlib
from collections.abc import Collection, Iterable
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from aioswitcher.api import SwitcherApi, packets
from aioswitcher.api.messages import SwitcherBaseResponse, SwitcherGetSchedulesResponse
from aioswitcher.bridge import SWITCHER_UDP_BROADCAST_PORTS, SwitcherBridge
from aioswitcher.schedule import Days

from local_home.contracts import Json

ISRAEL = ZoneInfo("Asia/Jerusalem")
UPDATE_SCHEDULE_PACKET = "fef0630002320102" + packets.REQUEST_FORMAT_TYPE1 + "{}" + packets.PAD_72_ZEROS + "00070c00{}"
# The schedules as the device keeps them, by the number of the slot.
type Records = dict[str, bytes]


class DeviceError(Exception):
    def __init__(self, code: str, status: int = 409) -> None:
        super().__init__(code)
        self.code, self.status = code, status


def schedule_records(response: SwitcherGetSchedulesResponse) -> Records:
    data = response.unparsed_response
    if not response.successful or len(data) < 49 or (len(data) - 49) % 16:
        raise DeviceError("schedule_read", 502)
    payload = data[45:-4]
    records = {str(payload[offset]): payload[offset : offset + 16] for offset in range(0, len(payload), 16)}
    if len(records) * 16 != len(payload) or records.keys() != {item.schedule_id for item in response.schedules}:
        raise DeviceError("schedule_read", 502)
    return records


def schedule_revision(records: Records) -> str:
    return hashlib.sha256(b"".join(records[key] for key in sorted(records, key=int))).hexdigest()[:24]


def schedule_view(record: bytes) -> Json:
    start, end = (datetime.fromtimestamp(int.from_bytes(record[i : i + 4], "little"), ISRAEL) for i in (4, 8))
    days = sorted(day.weekday for day in Days if record[2] & day.bit_rep)
    return {
        "id": str(record[0]),
        "enabled": record[1] == 1,
        "days": days,
        "start": start.strftime("%H:%M"),
        "end": end.strftime("%H:%M"),
        "start_at": None if days else start.isoformat(),
        "end_at": None if days else end.isoformat(),
        "editable": record[0] <= 15 and bool(days) and record[1] in (0, 1) and not record[2] & 1,
    }


def local_clock_stamp(day: date, clock: str) -> int:
    local = datetime.fromisoformat(f"{day}T{clock}")
    zoned = local.replace(tzinfo=ISRAEL)
    if zoned.astimezone(UTC).astimezone(ISRAEL).replace(tzinfo=None) != local:
        raise DeviceError("schedule_clock_gap", 422)
    return int(zoned.timestamp())


def weekly_record(record: bytes, values: Json, today: date) -> bytes:
    old = schedule_view(record)
    bits = sum(day.bit_rep for day in Days if day.weekday in values["days"])
    times = b"".join(
        record[offset : offset + 4]
        if old[key] == values[key]
        else local_clock_stamp(today, values[key]).to_bytes(4, "little")
        for key, offset in (("start", 4), ("end", 8))
    )
    return record[:2] + bytes([bits]) + record[3:4] + times + record[12:]


def schedule_creation_fields(start: int, end: int, days: Collection[int]) -> bytes:
    bits = sum(day.bit_rep for day in Days if day.weekday in days)
    return bytes([1, bits, 1]) + start.to_bytes(4, "little") + end.to_bytes(4, "little")


def next_schedule(rows: Iterable[Json], now: datetime) -> Json | None:
    candidates: list[tuple[float, str]] = []
    for row in rows:
        if not row["enabled"]:
            continue
        if not row["days"]:
            for action, key in (("on", "start_at"), ("off", "end_at")):
                stamp = datetime.fromisoformat(row[key]).timestamp()
                if stamp > now.timestamp():
                    candidates.append((stamp, action))
            continue
        for offset in range(-1, 8):
            day = now.date() + timedelta(days=offset)
            if day.weekday() not in row["days"]:
                continue
            end_day = day + timedelta(days=row["end"] < row["start"])
            for action, on, clock in (("on", day, row["start"]), ("off", end_day, row["end"])):
                try:
                    stamp = local_clock_stamp(on, clock)
                except DeviceError:
                    continue
                if stamp > now.timestamp():
                    candidates.append((stamp, action))
    if candidates:
        stamp, action = min(candidates)
        return {"at": stamp, "action": action}
    return None


# aioswitcher marks both classes as final, but it has no other way to reach the
# sockets of the bridge and the schedule commands. The version is pinned.
class DiscoveryBridge(SwitcherBridge):  # type: ignore[misc]
    @property
    def listening(self) -> bool:
        return self.is_running and all(
            (transport := self._transports.get(port)) is not None and not transport.is_closing()
            for port in SWITCHER_UDP_BROADCAST_PORTS
        )


class DeviceApi(SwitcherApi):  # type: ignore[misc]
    async def create_weekly(self, start: int, end: int, days: Collection[int]) -> SwitcherBaseResponse:
        timestamp, login = await self._login()
        if not login.successful:
            raise DeviceError("device_rejected", 502)
        data = schedule_creation_fields(start, end, days).hex()
        packet = packets.CREATE_SCHEDULE_PACKET.format(login.session_id, timestamp, self._device_id, data)
        return SwitcherBaseResponse(await self._send_packet("create schedule", packet))

    async def update_schedule(self, record: bytes) -> SwitcherBaseResponse:
        timestamp, login = await self._login()
        if not login.successful:
            raise DeviceError("device_rejected", 502)
        packet = UPDATE_SCHEDULE_PACKET.format(login.session_id, timestamp, self._device_id, record[:12].hex())
        return SwitcherBaseResponse(await self._send_packet("update schedule", packet))

    async def set_plug_auto_shutdown(self, minutes: int) -> SwitcherBaseResponse:
        timestamp, login = await self._login()
        if not login.successful:
            raise DeviceError("device_rejected", 502)
        seconds = (minutes * 60).to_bytes(4, "little").hex()
        packet = packets.SET_AUTO_OFF_SET_PACKET.format(login.session_id, timestamp, self._device_id, seconds)
        return SwitcherBaseResponse(await self._send_packet("set auto shutdown", packet))

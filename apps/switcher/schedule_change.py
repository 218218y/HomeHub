"""What a page may change in the schedules that a device keeps, and the command that does it."""

from dataclasses import dataclass
from datetime import date
from typing import Any

from aioswitcher.device import DeviceCategory

from local_home.contracts import Json
from protocol import DeviceError, Records, local_clock_stamp, schedule_creation_fields, schedule_view, weekly_record


@dataclass(frozen=True)
class NewSchedule:
    values: Json


@dataclass(frozen=True)
class DeletedSchedule:
    slot: str


@dataclass(frozen=True)
class SwitchedSchedule:
    slot: str
    enabled: bool


@dataclass(frozen=True)
class EditedSchedule:
    slot: str
    values: Json


type ScheduleChange = NewSchedule | DeletedSchedule | SwitchedSchedule | EditedSchedule


@dataclass(frozen=True)
class ScheduleWrite:
    action: str
    method: str
    arguments: tuple[Any, ...]
    # What the device should report afterwards, or None for a new schedule, whose slot the device chooses.
    wanted: Records | None

    def carried_out(self, before: Records, after: Records) -> bool:
        if self.wanted is not None:
            return after == self.wanted
        added = [row for slot, row in after.items() if slot not in before]
        return (
            len(added) == 1
            and all(after.get(slot) == record for slot, record in before.items())
            and added[0][1:12] == schedule_creation_fields(*self.arguments)
        )


def schedule_write(before: Records, change: ScheduleChange, category: DeviceCategory, today: date) -> ScheduleWrite:
    if isinstance(change, NewSchedule):
        if any(
            all(schedule_view(row)[key] == value for key, value in change.values.items()) for row in before.values()
        ):
            raise DeviceError("schedule_duplicate")
        start, end = (local_clock_stamp(today, change.values[key]) for key in ("start", "end"))
        return ScheduleWrite("schedule_add", "create_weekly", (start, end, change.values["days"]), None)
    slot = change.slot
    record = before.get(slot)
    if record is None:
        raise DeviceError("schedule_changed")
    others = {key: row for key, row in before.items() if key != slot}
    if isinstance(change, DeletedSchedule):
        return ScheduleWrite("schedule_delete", "delete_schedule", (f"{int(slot):x}",), others)
    if isinstance(change, SwitchedSchedule):
        action = "schedule_enable" if change.enabled else "schedule_disable"
        updated = record[:1] + bytes([change.enabled]) + record[2:]
    else:
        if category is not DeviceCategory.POWER_PLUG or not schedule_view(record)["editable"]:
            raise DeviceError("unsupported")
        action = "schedule_edit"
        updated = weekly_record(record, change.values, today)
        if any(
            row[2:3] == updated[2:3] and all(schedule_view(row)[key] == change.values[key] for key in ("start", "end"))
            for row in others.values()
        ):
            raise DeviceError("schedule_duplicate")
    return ScheduleWrite(action, "update_schedule", (updated,), {**before, slot: updated})

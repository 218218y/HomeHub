"""Export and restore of the user's Climate settings, schedules and scenes."""

from uuid import uuid4

from pydantic import BaseModel, Field

from local_home.contracts import Json
from local_home.errors import Invalid

from . import scheduler
from .controller import Controller
from .group_service import Groups
from .models import Display, Group, Mac, SavedDevice, Schedule, Timers, validate_action
from .schedule_service import Schedules
from .store import Store


class Backup(BaseModel):
    version: int
    display: Display
    timers: Timers = Field(default_factory=Timers)
    devices: dict[Mac, SavedDevice] = Field(max_length=200)
    schedules: list[Schedule] = Field(max_length=500)
    groups: list[Group] = Field(max_length=250)


def export_backup(controller: Controller, schedules: Schedules, groups: Groups, display: Json, timers: Timers) -> Json:
    derived = {"id", "source", "next", "next_action", "skipping", "editVersion"}
    return {
        "version": 1,
        "display": display,
        "timers": timers.model_dump(),
        "devices": {d["id"]: {k: d[k] for k in SavedDevice.model_fields} for d in controller.devices()},
        "schedules": [{k: v for k, v in s.items() if k not in derived} for s in schedules.list()],
        "groups": [{k: v for k, v in g.items() if k not in {"id", "revision"}} for g in groups.list()],
    }


def restore_backup(store: Store, controller: Controller, schedules: Schedules, backup: Backup) -> None:
    if backup.version != 1:
        raise Invalid("גרסת גיבוי אינה נתמכת")
    items = {str(uuid4()): scheduler.normalize(s) for s in backup.schedules}
    scheduled = {id: schedules.prepare(Schedule(**s), id, items) for id, s in items.items()}
    for group in backup.groups:
        for action in group.actions.values():
            validate_action(action)
    with store.transaction():
        for table in ("schedules", "groups"):
            for id in store.all(table):
                store.remove(table, id)
        for id, details in backup.devices.items():
            prior = store.get("devices", id)
            pending = {"ip": "", "version": 1, "model": "", "firmware": ""}
            store.put("devices", id, {**(prior or pending), **details.model_dump()})
        for id, item in scheduled.items():
            store.put("schedules", id, item)
        for group in backup.groups:
            store.put("groups", str(uuid4()), group.model_dump())
        store.put("settings", "display", backup.display.model_dump())
        store.put("settings", "timers", backup.timers.model_dump())
    controller.changed()

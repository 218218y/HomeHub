# ZONE and next_run are part of this module's interface.
from local_home.contracts import Action, Json
from local_home.household_schedules import HouseholdSchedules
from local_home.scheduler import (
    ZONE as ZONE,
    Scheduler as SharedScheduler,
    event_time,
    next_run as next_run,
    overlapping,
    wall_time,
)

from .controller import Controller
from .models import Schedule, validate_action
from .store import Store


def normalize(model: Schedule) -> Json:
    validate_action(model.action)
    data = model.model_dump(mode="json")
    data["devices"] = sorted(set(model.devices))
    data["days"] = sorted(set(model.days))
    if model.kind == "once":
        if not model.at or event_time(model.at) is None:
            raise ValueError("נדרש מועד חד־פעמי תקף בשעון ישראל")
    else:
        times = [model.time, model.end] if model.kind == "range" else [model.time]
        if not model.days or any(t is None or t.tzinfo is not None or t.second or t.microsecond for t in times):
            raise ValueError("בחרו ימים ושעה תקפה")
        if model.kind == "range" and (model.time == model.end or model.action.get("power") != 1):
            raise ValueError("טווח שעות דורש הפעלה וכיבוי בשעות שונות")
    if model.paused_until and wall_time(model.paused_until) is None:
        raise ValueError("מועד סיום ההשהיה אינו קיים במעבר לשעון קיץ")
    return data


def actions_conflict(action: Action, other: Action) -> bool:
    return action != other and (
        action.get("power") == 0
        or other.get("power") == 0
        or any(key in other and other[key] != value for key, value in action.items())
    )


def conflicting(a: Json, b: Json) -> bool:
    return overlapping(a, b, actions_conflict)


def is_shutdown(action: Action) -> bool:
    return action == {"power": 0}


class Scheduler(SharedScheduler):
    def __init__(self, store: Store, controller: Controller, household: HouseholdSchedules | None = None) -> None:
        super().__init__(store, controller, actions_conflict, is_shutdown=is_shutdown, household=household)

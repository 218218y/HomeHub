from local_home.scheduler import Scheduler as SharedScheduler
# ZONE and next_run are part of this module's interface.
from local_home.scheduler import ZONE as ZONE
from local_home.scheduler import event_time, overlapping, wall_time
from local_home.scheduler import next_run as next_run

from .models import validate_action


def normalize(model):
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


def actions_conflict(action, other):
    return action != other and (action.get("power") == 0 or other.get("power") == 0 or
                                any(key in other and other[key] != value for key, value in action.items()))


def conflicting(a, b):
    return overlapping(a, b, actions_conflict)


def is_shutdown(action):
    return action == {"power": 0}


class Scheduler(SharedScheduler):
    def __init__(self, store, controller, household=None):
        super().__init__(store, controller, actions_conflict, is_shutdown=is_shutdown, household=household)

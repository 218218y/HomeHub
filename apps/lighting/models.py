"""What a page may ask for, and the form in which it is kept."""

from datetime import datetime, time as WallClock
from time import time
from typing import Annotated, Literal, Self
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, model_validator

from local_home.contracts import Json
from local_home.scheduler import event_time, wall_time

OFF = {"main_power": False, "ambient_power": False}
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Action(Model):
    main_power: StrictBool | None = None
    main_night: StrictBool | None = None
    main_brightness: Annotated[StrictInt, Field(ge=1, le=100)] | None = None
    main_kelvin: Annotated[StrictInt, Field(ge=2700, le=6500)] | None = None
    ambient_power: StrictBool | None = None
    ambient_brightness: Annotated[StrictInt, Field(ge=1, le=100)] | None = None
    ambient_kelvin: Annotated[StrictInt, Field(ge=2700, le=6500)] | None = None
    ambient_rgb: Annotated[StrictInt, Field(ge=1, le=16777215)] | None = None
    ambient_hue: Annotated[StrictInt, Field(ge=0, le=359)] | None = None
    ambient_saturation: Annotated[StrictInt, Field(ge=0, le=100)] | None = None
    transition_ms: Annotated[StrictInt, Field(ge=0, le=10000)] | None = None

    @model_validator(mode="after")
    def validate_settings(self) -> Self:
        values = self.model_dump(exclude_none=True, exclude={"transition_ms"})
        if not values:
            raise ValueError("יש לבחור פעולת תאורה")
        if (self.ambient_hue is None) != (self.ambient_saturation is None):
            raise ValueError("גוון ורוויה נדרשים יחד")
        if sum(value is not None for value in (self.ambient_kelvin, self.ambient_rgb, self.ambient_hue)) > 1:
            raise ValueError("יש לבחור מצב צבע אחד להילה")
        if self.main_night is True and self.main_kelvin is not None:
            raise ValueError("טמפרטורת צבע זמינה במצב יום")
        for channel in ("main", "ambient"):
            if values.get(f"{channel}_power") is False and any(
                key.startswith(channel + "_") and key != f"{channel}_power" for key in values
            ):
                raise ValueError("הגדרות האור נשלחות כאשר הערוץ פעיל")
        return self


class Profile(Model):
    name: Title
    action: Action
    icon: Literal["sun", "moon", "work", "color"] = "sun"
    favorite: StrictBool = False


class Schedule(Model):
    name: Title
    kind: Literal["once", "weekly", "range"]
    action: Action | None = None
    profile: str | None = Field(default=None, max_length=36)
    at: datetime | None = None
    time: WallClock | None = None
    end: WallClock | None = None
    days: list[Annotated[StrictInt, Field(ge=0, le=6)]] = Field(default_factory=list, max_length=7)
    enabled: StrictBool = True
    paused_until: datetime | None = None

    @model_validator(mode="after")
    def validate_time(self) -> Self:
        if (self.action is None) == (self.profile is None):
            raise ValueError("יש לבחור פעולה או פרופיל")
        if self.kind == "once":
            if not self.at or event_time(self.at) is None:
                raise ValueError("יש להזין מועד תקף")
        else:
            clocks = (self.time, self.end) if self.kind == "range" else (self.time,)
            if not self.days or any(t is None or t.tzinfo or t.second or t.microsecond for t in clocks):
                raise ValueError("יש לבחור ימים ושעה תקפה")
            if self.kind == "range" and self.time == self.end:
                raise ValueError("יש לבחור שעות התחלה וסיום שונות")
        if self.paused_until is not None and wall_time(self.paused_until) is None:
            raise ValueError("מועד סיום ההשהיה אינו קיים בשעון ישראל")
        return self


def present(action: Json | None) -> Json | None:
    """An action names only the settings it changes; the page refuses a setting without a value."""
    return action and {key: value for key, value in action.items() if value is not None}


def schedule_definition(form: Schedule, device_id: str) -> Json:
    spec = form.model_dump(mode="json")
    spec["action"] = present(spec["action"])
    action = {"profile": form.profile} if form.profile else dict(spec["action"])
    return {**spec, "action": action, "devices": [device_id], "form": spec, "end_action": OFF}


def schedule_record(form: Schedule, device_id: str) -> Json:
    return {**schedule_definition(form, device_id), "cursor": time(), "revision": str(uuid4()), "skip": None}


def is_shutdown(action: Json) -> bool:
    return action.keys() <= OFF.keys() | {"transition_ms"} and all(
        action.get(key) is value for key, value in OFF.items()
    )


def actions_conflict(first: Json, second: Json) -> bool:
    if "profile" in first or "profile" in second:
        return first != second
    try:
        if any(key in second and second[key] != value for key, value in first.items()):
            return True
        Action(**(first | second))
        return False
    except ValueError:
        return True

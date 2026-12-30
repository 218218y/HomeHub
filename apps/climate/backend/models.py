from collections.abc import Mapping
from datetime import datetime, time as ClockTime
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StrictBool, StrictInt, StringConstraints

from .lan import FIELDS

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
Area = Annotated[str, StringConstraints(strip_whitespace=True, max_length=80)]
Mac = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{12}$")]


def normalize_power(value: object) -> object:
    if isinstance(value, dict) and type(value.get("power")) is bool:
        return {**value, "power": int(value["power"])}
    return value


# Minutes until a unit turns itself off, up to a whole day. Zero is no timer.
Minutes = Annotated[StrictInt, Field(ge=0, le=1440)]
Action = Annotated[dict[str, StrictInt], BeforeValidator(normalize_power)]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class DeviceDetails(Model):
    name: Name
    area: Area = ""
    favorite: StrictBool = False


class SavedDevice(DeviceDetails):
    auto_off: Minutes = 0


class Timer(Model):
    minutes: Minutes


class Timers(Model):
    """The lengths that the page offers in one press."""

    minutes: list[Annotated[StrictInt, Field(ge=1, le=1440)]] = Field(default=[30, 45, 60, 120], max_length=8)


class Display(Model):
    theme: Literal["light", "dark", "system"] = "system"
    layout: Literal["cards", "list"] = "cards"
    size: Literal["normal", "small", "large"] = "normal"
    sort: Literal["manual", "area", "favorite"] = "manual"
    order: list[Mac] = Field(default_factory=list, max_length=200)
    network: str | None = Field(default=None, max_length=15)


class Group(Model):
    name: Name
    actions: dict[Mac, Action] = Field(min_length=1, max_length=200)


class Schedule(Model):
    name: Name
    devices: list[Mac] = Field(min_length=1, max_length=200)
    action: Action
    kind: Literal["weekly", "once", "range"]
    days: list[Annotated[StrictInt, Field(ge=0, le=6)]] = Field(default_factory=list, max_length=7)
    time: ClockTime | None = None
    end: ClockTime | None = None
    at: datetime | None = None
    enabled: StrictBool = True
    paused_until: datetime | None = None


class InvalidAction(ValueError):
    """An action turned away by validation, which runs before anything is sent."""


def validate_action(action: Mapping[str, object]) -> None:
    if not action or any(
        key not in FIELDS or type(value) is not int or value not in FIELDS[key][1] for key, value in action.items()
    ):
        raise InvalidAction("פקודת מזגן או ערך אינם נתמכים")
    if action.get("power") == 0 and len(action) > 1:
        raise InvalidAction("כיבוי מתוזמן יכול לכלול פקודת כיבוי בלבד")

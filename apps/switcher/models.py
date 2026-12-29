"""What a page may send."""

from typing import Annotated, Self

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, model_validator

Uid = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{24}$")]
Clock = Annotated[str, StringConstraints(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Power(Body):
    on: StrictBool
    minutes: Annotated[StrictInt, Field(ge=1, le=180)] | None = None

    @model_validator(mode="after")
    def validate_timer(self) -> Self:
        if not self.on and self.minutes is not None:
            raise ValueError("a timer can only be used when turning on")
        return self


class Preferences(Body):
    alias: str = Field("", max_length=70)
    room: str = Field("", max_length=45)
    favorite: StrictBool = False


class BackupDevice(Preferences):
    id: Uid


class Backup(Body):
    version: Annotated[StrictInt, Field(ge=1, le=1)]
    devices: list[BackupDevice] = Field(max_length=100)

    @model_validator(mode="after")
    def unique_devices(self) -> Self:
        if len({row.id for row in self.devices}) != len(self.devices):
            raise ValueError("duplicate devices")
        return self


class Schedule(Body):
    revision: Uid
    start: Clock
    end: Clock
    days: set[Annotated[StrictInt, Field(ge=0, le=6)]] = Field(min_length=1, max_length=7)

    @model_validator(mode="after")
    def validate_times(self) -> Self:
        if self.start == self.end:
            raise ValueError("start and end must be different")
        return self


class ScheduleRevision(Body):
    revision: Uid


class ScheduleState(ScheduleRevision):
    enabled: StrictBool


class AutoShutdown(Body):
    minutes: Annotated[StrictInt, Field(ge=0, le=1440)]
    expected_seconds: Annotated[StrictInt, Field(ge=0, le=0xFFFFFFFF)]

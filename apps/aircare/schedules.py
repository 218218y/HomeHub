"""Shared weekly and dated schedules. Only Platform may claim a physical occurrence."""

from datetime import date as CalendarDate
from pathlib import Path
from time import time
from typing import Self
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, model_validator

from local_home.contracts import Json
from local_home.json_files import read_json, write_json
from miot import FIELDS
from registry import DeviceError, Registry


class ScheduleSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: StrictInt = Field(ge=0, le=3)
    field: str | None = None
    value: StrictInt | None = None

    @model_validator(mode="after")
    def validate_strength(self) -> Self:
        allowed = {2: {"favoriteLevel", "favoriteSpeed"}, 3: {"fanLevel", "manualLevel"}}
        if self.field is None and self.value is None:
            return self
        if self.field not in allowed.get(self.mode, set()) or not FIELDS[self.field].valid(self.value):
            raise ValueError("Invalid scheduled intensity")
        return self


class Schedule(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    device: str = Field(pattern=r"^[a-f0-9]{8}$")
    model: str = Field(pattern=r"^zhimi\.airp\.mb5a?$")
    name: str = Field(min_length=1, max_length=64, pattern=r"^[^\x00-\x1f\x7f]+$")
    minute: StrictInt = Field(ge=0, le=1439)
    sensor: str | None = Field(default=None, pattern=r"^[a-f0-9]{8}$")
    threshold: StrictInt | None = Field(default=None, ge=1, le=1000)
    date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    days: StrictInt = Field(ge=1, le=127)
    power: StrictBool
    enabled: StrictBool
    settings: ScheduleSettings | None = None

    @model_validator(mode="after")
    def validate_power(self) -> Self:
        if (self.sensor is None) != (self.threshold is None):
            raise ValueError("Incomplete condition")
        if self.date and self.days != 1 << (CalendarDate.fromisoformat(self.date).isoweekday() % 7):
            raise ValueError("Wrong weekday for date")
        if not self.power and self.settings is not None:
            raise ValueError("A power-off schedule cannot change operating settings")
        return self


class ScheduleEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    value: Schedule | None
    revision: StrictInt = Field(ge=0, le=2147483647)
    editId: UUID | None


def read(path: Path) -> Json:
    result = read_json(path, {})
    if not isinstance(result, dict):
        raise ValueError("invalid schedule file")
    return result


class ScheduleLibrary:
    def __init__(self, directory: Path, registry: Registry) -> None:
        self.registry = registry
        self.edits = directory / "aircare-schedule-edits.json"
        self.cloud = directory / "aircare-schedule-cloud.json"

    def state(self) -> tuple[Json, Json]:
        return read(self.edits), read(self.cloud)

    @staticmethod
    def projected(edits: Json, cloud: Json) -> dict[str, Json]:
        rows: dict[str, Json] = {}
        for identity, item in cloud.get("items", {}).items():
            rows[identity] = {**item, "id": identity, "editId": None, "pending": False, "conflict": False}
        for identity, edit in edits.items():
            scope = cloud.get("scope")
            if not scope or edit.get("editScope") not in (
                scope,
                scope + "|aircare-settings-v2",
                scope + "|aircare-date-v3",
            ):
                continue
            receipt = cloud.get("processed", {}).get(identity, {})
            item = rows.get(identity, {"id": identity, "value": None, "revision": 0})
            if receipt.get("editId") == edit["editId"]:
                if receipt.get("conflict"):
                    rows[identity] = {
                        **item,
                        "conflict": True,
                        "pending": False,
                        "editId": None,
                        "rejectedValue": edit["value"],
                    }
            else:
                rows[identity] = {
                    **item,
                    "value": edit["value"],
                    "editId": edit["editId"],
                    "pending": True,
                    "conflict": False,
                }
        return rows

    def overview(self) -> Json:
        edits, cloud = self.state()
        rows = self.projected(edits, cloud)
        return {
            "configured": bool(cloud.get("scope")),
            "fresh": bool(cloud.get("scope")) and abs(time() * 1000 - cloud.get("readAt", 0)) < 20000,
            "dated": cloud.get("dated") is True,
            "scheduleProtocol": cloud.get("scheduleProtocol", 1),
            "schedules": [
                item
                for item in rows.values()
                if item["value"] is not None or item.get("pending") or item.get("conflict")
            ],
        }

    def change(self, change: ScheduleEdit) -> Json:
        # The ASGI route has no await inside this transaction. Platform only
        # writes its own projection, and CAS detects edits from another node.
        edits, cloud = self.state()
        if not cloud.get("scope"):
            raise DeviceError("scheduleNotConfigured")
        identity = str(change.id)
        current = self.projected(edits, cloud).get(identity, {"revision": 0, "editId": None})
        if current["revision"] != change.revision or current.get("editId") != (
            str(change.editId) if change.editId else None
        ):
            raise DeviceError("scheduleConflict")
        dated = bool(
            change.value
            and (change.value.date or change.value.sensor)
            or (current.get("value") or {}).get("date")
            or (current.get("value") or {}).get("sensor")
            or edits.get(identity, {}).get("editScope") == cloud["scope"] + "|aircare-date-v3"
        )
        if dated and cloud.get("dated") is not True:
            raise DeviceError("scheduleNotConfigured")
        rich = (
            bool((current.get("value") or {}).get("settings"))
            or bool(change.value and change.value.settings)
            or edits.get(identity, {}).get("editScope") == cloud["scope"] + "|aircare-settings-v2"
        )
        if rich and cloud.get("scheduleProtocol") != 2:
            raise DeviceError("scheduleNotConfigured")
        if change.value is not None:
            if change.value.sensor:
                self.registry.entry(change.value.sensor)
            device = self.registry.entry(change.value.device)
            if device["model"] != change.value.model:
                raise DeviceError("identityMismatch")
        if identity not in edits and len(edits) >= 512:
            raise DeviceError("scheduleLimit")
        edits[identity] = {
            "value": change.value.model_dump(exclude_none=True) if change.value is not None else None,
            "editId": str(uuid4()),
            "editScope": cloud["scope"] + ("|aircare-date-v3" if dated else "|aircare-settings-v2" if rich else ""),
            "baseRevision": current["revision"],
            "priorEdit": current.get("editId"),
        }
        write_json(self.edits, edits)
        return self.overview()

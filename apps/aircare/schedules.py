"""Shared weekly on/off schedules. Only Platform may claim a physical occurrence."""

import json
import os
from pathlib import Path
from time import time
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt

from devices import DeviceError


class Schedule(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    device: str = Field(pattern=r"^[a-f0-9]{8}$")
    model: str = Field(pattern=r"^zhimi\.airp\.mb5a?$")
    name: str = Field(min_length=1, max_length=64, pattern=r"^[^\x00-\x1f\x7f]+$")
    minute: StrictInt = Field(ge=0, le=1439)
    days: StrictInt = Field(ge=1, le=127)
    power: StrictBool
    enabled: StrictBool


class ScheduleEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    value: Schedule | None
    revision: StrictInt = Field(ge=0, le=2147483647)
    editId: UUID | None


def read(path, fallback):
    try:
        with path.open("rb") as source:
            body = source.read(1024 * 1024 + 1)
        if len(body) > 1024 * 1024:
            raise ValueError("schedule file too large")
        result = json.loads(body)
        if not isinstance(result, dict):
            raise ValueError("invalid schedule file")
        return result
    except FileNotFoundError:
        return fallback


class ScheduleLibrary:
    def __init__(self, directory, devices):
        self.dir = Path(directory)
        self.devices = devices
        self.edits = self.dir / "aircare-schedule-edits.json"
        self.cloud = self.dir / "aircare-schedule-cloud.json"

    def state(self):
        return read(self.edits, {}), read(self.cloud, {})

    @staticmethod
    def projected(edits, cloud):
        rows = {}
        for identity, item in cloud.get("items", {}).items():
            rows[identity] = {**item, "id": identity, "editId": None, "pending": False, "conflict": False}
        for identity, edit in edits.items():
            if edit.get("editScope") != cloud.get("scope"):
                continue
            receipt = cloud.get("processed", {}).get(identity, {})
            item = rows.get(identity, {"id": identity, "value": None, "revision": 0})
            if receipt.get("editId") == edit["editId"]:
                if receipt.get("conflict"):
                    rows[identity] = {**item, "conflict": True, "pending": False, "editId": None,
                                      "rejectedValue": edit["value"]}
            else:
                rows[identity] = {**item, "value": edit["value"], "editId": edit["editId"], "pending": True, "conflict": False}
        return rows

    def overview(self):
        edits, cloud = self.state()
        rows = self.projected(edits, cloud)
        return {"configured": bool(cloud.get("scope")),
                "fresh": bool(cloud.get("scope")) and abs(time()*1000-cloud.get("readAt", 0)) < 20000,
                "schedules": [item for item in rows.values() if item["value"] is not None or item.get("pending") or item.get("conflict")]}

    def change(self, change):
        # The ASGI route has no await inside this transaction. Platform only
        # writes its own projection, and CAS detects edits from another node.
        edits, cloud = self.state()
        if not cloud.get("scope"):
            raise DeviceError("scheduleNotConfigured")
        identity = str(change.id)
        current = self.projected(edits, cloud).get(identity, {"revision": 0, "editId": None})
        if current["revision"] != change.revision or current.get("editId") != (str(change.editId) if change.editId else None):
            raise DeviceError("scheduleConflict")
        if change.value is not None:
            device = self.devices.entry(change.value.device)
            if device["model"] != change.value.model:
                raise DeviceError("identityMismatch")
        if identity not in edits and len(edits) >= 512:
            raise DeviceError("scheduleLimit")
        edits[identity] = {"value": change.value.model_dump() if change.value is not None else None,
                           "editId": str(uuid4()), "editScope": cloud["scope"],
                           "baseRevision": current["revision"], "priorEdit": current.get("editId")}
        draft = self.dir / f"aircare-schedule-{uuid4()}.pending"
        try:
            with draft.open("x", encoding="utf-8") as output:
                json.dump(edits, output, ensure_ascii=False, separators=(",", ":"))
                output.flush()
                os.fsync(output.fileno())
            os.replace(draft, self.edits)
        finally:
            draft.unlink(missing_ok=True)
        return self.overview()

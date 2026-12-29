"""Validate and prepare Lighting state from an immutable Platform backup."""

import json
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from time import time

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "apps/lighting"), str(ROOT / "shared/python/local_home")]

from lan import local_ipv4
from library import Backup
from models import schedule_record
from store import Store


def device_record(value):
    if value is None:
        return None
    fields = {"id": 34, "ip": 15, "model": 100, "firmware": 30, "name": 120}
    if not isinstance(value, dict) or set(value) != {*fields, "commands"}:
        raise ValueError("Unsupported Lighting device record")
    if any(not isinstance(value[k], str) or len(value[k]) > size for k, size in fields.items()):
        raise ValueError("Unsupported Lighting device fields")
    commands = value["commands"]
    if (
        not re.fullmatch(r"0x[0-9a-f]{1,32}", value["id"])
        or local_ipv4(value["ip"]) != value["ip"]
        or not isinstance(commands, list)
        or len(commands) > 256
        or any(not isinstance(method, str) or not re.fullmatch(r"[a-zA-Z0-9_]{1,80}", method) for method in commands)
    ):
        raise ValueError("Unsupported Lighting device capabilities")
    return value


def read_source(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or db.execute(
            "PRAGMA user_version"
        ).fetchone() != (0,):
            raise ValueError("Unsupported Lighting backup database")

        def records(kind, limit):
            rows = db.execute("SELECT id,data FROM records WHERE kind=? LIMIT ?", (kind, limit + 1)).fetchall()
            if len(rows) > limit or any(len(data) > 65536 for _, data in rows):
                raise ValueError("Lighting backup records exceed the application limit")
            return {identity: json.loads(data) for identity, data in rows}

        settings = dict(db.execute("SELECT id,data FROM records WHERE kind='settings' AND id IN ('device','name')"))
        device = device_record(json.loads(settings.get("device", "null")))
        profile = Backup.model_validate(
            {
                "version": 1,
                "name": json.loads(settings.get("name", '"My lamp"')),
                "profiles": {
                    identity: {key: value for key, value in item.items() if key != "updated"}
                    for identity, item in records("profiles", 120).items()
                },
                "schedules": {identity: item["form"] for identity, item in records("schedules", 150).items()},
            }
        )
        if profile.schedules and (
            device is None
            or any(
                schedule.profile and schedule.profile not in profile.profiles for schedule in profile.schedules.values()
            )
        ):
            raise ValueError("Lighting backup contains schedules with missing targets")
        return device, profile


def write_profile(destination, device, profile):
    store = Store(destination)
    try:
        with store.transaction():
            store.put("settings", "name", profile.name)
            if device is not None:
                store.put("settings", "device", device)
            for identity, item in profile.profiles.items():
                store.put("profiles", identity, {**item.model_dump(exclude_none=True), "updated": time()})
            for identity, form in profile.schedules.items():
                disabled = form.model_copy(update={"enabled": False})
                store.put("schedules", identity, schedule_record(disabled, device["id"]))
        if store.db.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
            raise ValueError("Could not seal the staged Lighting profile")
        if store.db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("Invalid staged Lighting database")
    finally:
        store.db.close()


def main():
    device, profile = read_source(Path(sys.argv[1]).resolve(strict=True))
    if len(sys.argv) == 3:
        write_profile(Path(sys.argv[2]), device, profile)
    print(
        json.dumps(
            {
                "deviceConfigured": device is not None,
                "profiles": len(profile.profiles),
                "schedules": len(profile.schedules),
                "enabledInBackup": sum(row.enabled for row in profile.schedules.values()),
            }
        )
    )


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Lighting backup or staged profile failed business data validation.")

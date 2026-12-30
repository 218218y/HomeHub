"""Keeps the timers of the units the same on all the computers of the home.

A row is the timer of one unit ('timer:<id>'), the time it always gets after it is turned on
('auto-off:<id>'), or the lengths that the page offers ('shortcuts').
"""

from pathlib import Path
from time import time

from local_home.contracts import Json
from local_home.json_files import read_json, write_json
from local_home.shared_rows import merge_rows, rank, shared_home, trusted

from .store import Store

STATE = "climate_timer_sync"
# The home computer acts first. Each of the others waits this long for the ones before it.
END_STEP = 20
# Without the cloud, a timer that this computer holds may have been changed elsewhere. All the
# computers then wait, so that a short interruption passes before any of them acts alone.
ALONE_AFTER = 90
# A loop that runs every second and paused this long was stopped, usually by a computer that slept.
SLEPT = 30


def timer_row(entry: Json) -> Json | None:
    off_at = entry.get("off_at")
    if off_at is None and not entry.get("timer_canceled"):
        return None
    return {"offAt": None if off_at is None else round(off_at), "canceled": off_at is None}


class TimerSync:
    def __init__(self, directory: Path, store: Store) -> None:
        self.store = store
        self.cloud = directory / "climate-timers-cloud.json"
        self.edits = directory / "climate-timers-edits.json"
        self.projection: Json = {}
        self.turned = self.awake_since = time()

    @property
    def shared(self) -> bool:
        return shared_home(self.cloud)

    def turn(self, since: float, step: float = END_STEP) -> bool:
        """Whether this computer may act now on something that was due at `since`."""
        now = time()
        if not self.shared:
            return now >= since
        if self.projection.get("scope") and trusted(self.projection):
            return now >= since + step * rank(self.projection)
        return now >= max(since, self.awake_since) + ALONE_AFTER

    def reconcile(self) -> list[str]:
        """Joins the timers here with those of the home. Answers the units whose timer changed."""
        now = time()
        if now - self.turned > SLEPT:
            self.awake_since = now
        self.turned = now
        if not self.shared:
            return []
        self.projection = read_json(self.cloud, {})
        if not isinstance(self.projection.get("scope"), str):
            return []
        with self.store.transaction():
            devices = self.store.all("devices")
            local: dict[str, Json] = {}
            for id, entry in devices.items():
                if (timer := timer_row(entry)) is not None:
                    local[f"timer:{id}"] = timer
                if entry.get("auto_off"):
                    local[f"auto-off:{id}"] = {"minutes": entry["auto_off"]}
            if (shortcuts := self.store.get("settings", "timers")) is not None:
                local["shortcuts"] = shortcuts
            state = self.store.get("settings", STATE) or {}
            merged = merge_rows(
                state, self.projection, local, lambda key: key == "shortcuts" or key.partition(":")[2] in devices
            )
            if merged is None:
                return []
            changed = [self.take(key, value) for key, value in merged.taken.items()]
            if state != merged.state:
                self.store.put("settings", STATE, merged.state)
        if read_json(self.edits, {}) != merged.state["pending"]:
            write_json(self.edits, merged.state["pending"])
        return changed

    def take(self, key: str, value: Json | None) -> str:
        """Keeps a row of the home here, and answers its unit."""
        kind, _, id = key.partition(":")
        if kind == "shortcuts":
            if value is None:
                self.store.remove("settings", "timers")
            else:
                self.store.put("settings", "timers", value)
            return ""
        entry = self.store.get("devices", id) or {}
        if kind == "auto-off":
            entry["auto_off"] = value["minutes"] if value else 0
        else:
            entry |= {
                "off_at": value and value["offAt"],
                "timer_canceled": bool(value and value["canceled"]),
                "timer_failed": False,
                "turned_on": None,
            }
        self.store.put("devices", id, entry)
        return id if kind == "timer" else ""

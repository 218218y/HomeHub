"""Local estimates from broadcasts, independent of commands and of the live-state feed."""

import math
import sqlite3
import time
from collections.abc import Iterator
from typing import Protocol

from local_home.contracts import Json


class EnergyStore(Protocol):
    def add_energy(self, uid: str, rows: list[tuple[int, float, float, int]]) -> None: ...


class Meter:
    """Only integrate adjacent broadcasts. A restart deliberately drops the last partial interval."""

    def __init__(self, store: EnergyStore, stale_after: int) -> None:
        self.store = store
        self.stale_after = stale_after
        self.previous: dict[str, tuple[float, float, int]] = {}
        self.latest: dict[str, float] = {}

    def sample(self, uid: str, watts: int | None, tick: float) -> None:
        if type(watts) is not int or not 0 <= watts <= 65535:
            self.previous.pop(uid, None)
            return
        now = time.time()
        if now < self.latest.get(uid, 0):
            self.previous.pop(uid, None)
            return
        self.latest[uid] = now
        before = self.previous.get(uid)
        self.previous[uid] = (now, tick, watts)
        if before is None:
            return
        start, previous_tick, previous_watts = before
        elapsed = now - start
        # Skip lost broadcasts, sleep and wall-clock corrections. Do not bridge gaps with the last value.
        if not 0 < elapsed < self.stale_after or abs(elapsed - (tick - previous_tick)) > 1:
            return
        if elapsed < 20 and previous_watts == watts:
            self.previous[uid] = before
            return
        self.store.add_energy(uid, list(intervals(start, now, previous_watts, watts)))


def intervals(start: float, end: float, before: int, after: int) -> Iterator[tuple[int, float, float, int]]:
    """Split one trapezoidal estimate at UTC minute boundaries. Units: watt-seconds and seconds."""
    slope = (after - before) / (end - start)
    current = start
    while current < end:
        minute = math.floor(current / 60) * 60
        until = min(end, minute + 60)
        mean = before + slope * ((current - start) + (until - start)) / 2
        yield minute, (until - current) * mean, until - current, max(before, after)
        current = until


def history(db: sqlite3.Connection, uid: str, hours: int) -> Json:
    # Include only complete minutes, counting backwards from the last full minute.
    until = int(time.time() // 60) * 60
    since = until - hours * 3600
    span = 3600 if hours == 24 else 86400
    rows = db.execute(
        """SELECT (minute - ?) / ? AS bucket, SUM(watt_seconds), SUM(seconds), MAX(peak)
             FROM energy_minutes WHERE device_id=? AND minute>=? AND minute<? GROUP BY bucket""",
        (since, span, uid, since, until),
    )
    series = [{"at": since + n * span, "kwh": None, "seconds": 0, "peak": None} for n in range(hours * 3600 // span)]
    for index, energy, covered, peak in rows:
        series[index].update(kwh=energy / 3_600_000, seconds=min(span, max(0.01, round(covered, 2))), peak=peak)
    return {"until": until, "interval": span, "series": series}

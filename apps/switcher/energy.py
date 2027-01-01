"""Local estimates from broadcasts, independent of commands and of the live-state feed."""

import math
import sqlite3
import time
from collections.abc import Iterator
from datetime import date, datetime, timedelta
from typing import Protocol

from local_home.contracts import Json
from protocol import ISRAEL


class EnergyStore(Protocol):
    def add_energy(self, uid: str, rows: list[tuple[int, float, float, int]]) -> None: ...


LOAD_THRESHOLDS = (50, 250, 500, 1000, 1500, 2000)


class Meter:
    """Only integrate adjacent broadcasts. A restart deliberately drops the last partial interval."""

    def __init__(self, store: EnergyStore, stale_after: int) -> None:
        self.store = store
        self.stale_after = stale_after
        self.previous: dict[str, tuple[float, float, int]] = {}
        self.latest: dict[str, float] = {}

        self.load_since: dict[str, dict[int, float]] = {}
        self.last_load: dict[str, tuple[float, float]] = {}

    def track_load(self, uid: str, watts: int | None, tick: float) -> None:
        now = time.time()
        previous = self.last_load.get(uid)
        starts = self.load_since.setdefault(uid, {})
        if (
            previous is None
            or not 0 < tick - previous[0] < self.stale_after
            or abs((now - previous[1]) - (tick - previous[0])) > 1
        ):
            starts.clear()
        self.last_load[uid] = tick, now
        for limit in LOAD_THRESHOLDS:
            if type(watts) is int and limit <= watts <= 65535:
                starts.setdefault(limit, tick)
            else:
                starts.pop(limit, None)

    def load_seconds(self, uid: str, tick: float) -> dict[str, int]:
        last = self.last_load.get(uid)
        if last is None or not 0 <= tick - last[0] < self.stale_after:
            return {}
        return {str(limit): int(last[0] - start) for limit, start in self.load_since[uid].items()}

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


# VAT-inclusive domestic energy price, excluding fixed fees. See Switcher README.
JAN_2027 = int(datetime(2027, 1, 1, tzinfo=ISRAEL).timestamp())
JUL_2026 = int(datetime(2026, 7, 1, tzinfo=ISRAEL).timestamp())


def rate(at: int) -> float:
    if at >= JAN_2027:
        return 0.6464
    return 0.6352 if at >= JUL_2026 else 0.6432


def history(db: sqlite3.Connection, uid: str, hours: int, first: date | None = None, last: date | None = None) -> Json:
    # Include only complete minutes, counting backwards from the last full minute.
    until = int(time.time() // 60) * 60
    since = until - hours * 3600
    span = 3600 if hours == 24 else 86400
    today = datetime.fromtimestamp(until, ISRAEL).date()
    earliest = today - timedelta(days=365)
    if first is not None and last is not None:
        if not earliest <= first <= last <= today:
            raise ValueError("range")
        boundaries = [
            int(datetime.combine(first + timedelta(days=i), datetime.min.time(), ISRAEL).timestamp())
            for i in range((last - first).days + 2)
        ]
        span = 86400
    else:
        boundaries = list(range(since, until + 1, span))
    series: list[Json] = []
    cost = 0.0
    for start, end in zip(boundaries[:-1], boundaries[1:], strict=True):
        cutoff = min(until, end)
        kwh = None
        seconds = 0.0
        peak = None
        # Price changes can also fall inside a rolling 24-hour bar.
        stops = [start, *(t for t in (JUL_2026, JAN_2027) if start < t < cutoff), cutoff]
        for a, b in zip(stops[:-1], stops[1:], strict=True):
            energy, covered, maximum = db.execute(
                """SELECT SUM(watt_seconds),SUM(seconds),MAX(peak) FROM energy_minutes
                 WHERE device_id=? AND minute>=? AND minute<?""",
                (uid, a, b),
            ).fetchone()
            if covered:
                units = energy / 3_600_000
                kwh = (kwh or 0.0) + units
                cost += units * rate(a)
                seconds += covered
                peak = max(peak or 0, maximum)
        series.append(
            {
                "at": start,
                "end": end,
                "kwh": kwh,
                "seconds": 0 if not seconds else min(end - start, max(0.01, round(seconds, 2))),
                "peak": peak,
            }
        )
    return {
        "until": boundaries[-1],
        "interval": span,
        "series": series,
        "cost": cost,
        "rate": rate(until),
        "today": today.isoformat(),
        "earliest": earliest.isoformat(),
        "measuredUntil": min(until, boundaries[-1]),
    }

"""Why a device turned on or off, from its own counters.

A device does not report who switched it. It reports how long its last run took, what is left of the present one
and its auto shutdown, and it keeps its schedules. A run that reached one of these ended by itself, and any other
change came from somebody: the button of the device or another application.
"""

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

from local_home.contracts import Json
from protocol import ISRAEL, Counters, DeviceError, local_clock_stamp

type Cause = Literal["person", "auto_shutdown", "timer", "schedule", "unseen"]
# Whole seconds in the reports, and up to about a second between two of them.
EXACT = 5
# A schedule is carried out by the clock of the device.
SCHEDULE_CLOCK = 30


@dataclass(frozen=True)
class Change:
    action: Literal["on", "off"]
    at: float
    # Nothing where the counters do not tell.
    cause: Cause | None
    # The length of the run that ended.
    seconds: int | None = None


def shut_down(counters: Counters) -> bool:
    return counters.limit > 0 and abs(counters.ran - counters.limit) <= EXACT


def scheduled(items: Iterable[Json], change: Change) -> bool:
    """Whether a schedule that is in force turns the device to this state at this time."""
    key = "start" if change.action == "on" else "end"
    today = datetime.fromtimestamp(change.at, ISRAEL).date()
    for item in items:
        if not item["enabled"]:
            continue
        stamps = [] if item["days"] else [datetime.fromisoformat(item[key + "_at"]).timestamp()]
        # Around midnight the schedule may belong to the day before or after.
        for day in (today + timedelta(days=offset) for offset in (-1, 0, 1)) if item["days"] else ():
            begun = day - timedelta(days=key == "end" and item["end"] < item["start"])
            if begun.weekday() in item["days"]:
                try:
                    stamps.append(local_clock_stamp(day, item[key]))
                except DeviceError:
                    continue
        if any(abs(stamp - change.at) <= SCHEDULE_CLOCK for stamp in stamps):
            return True
    return False


def turned_on(now: float, counters: Counters | None) -> Change:
    if counters is None:
        return Change("on", now, None)
    planned = counters.ran + counters.left
    timed = counters.left > 0 and abs(planned - counters.limit) > EXACT
    return Change("on", now - counters.ran, "timer" if timed else "person")


def turned_off(now: float, counters: Counters | None, seen: float, before: Counters | None) -> Change:
    """After a report at `seen` that the device is on, with the counters of that report."""
    if counters is None or before is None:
        return Change("off", now, None)
    ran = counters.ran
    at = min(now, max(seen, seen - before.ran + ran))
    if shut_down(counters):
        return Change("off", at, "auto_shutdown", ran)
    ended = 0 < before.left <= ran - before.ran + EXACT
    return Change("off", at, "timer" if ended else "person", ran)


def turned_off_unseen(now: float, counters: Counters | None, started: float, seen: float) -> Change:
    """After a time without reports, in a run that began at `started` and still went on at `seen`."""
    if counters is not None:
        end = started + counters.ran
        # Another run of this length would not have had the time to end, so this is the same one.
        if seen - EXACT <= end <= now + EXACT and now - seen < counters.ran:
            # A timer cannot be told from a hand here, since what was left of the run was not seen.
            return Change("off", min(now, end), "auto_shutdown" if shut_down(counters) else None, counters.ran)
    return Change("off", now, "unseen")

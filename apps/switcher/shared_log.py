"""One log for all the computers of the home.

Every computer hears the switches by itself, but only while it is on and at home. Each one therefore offers what
the home does not know yet, and takes what the others told. Platform carries both through the cloud. The same
change is heard by several computers, so the lines that tell of it are joined here into one, from the computer
that knows the most about it: a command knows more than a report, and a report with a reason more than one without.
"""

import asyncio
import logging
import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from uuid import UUID, uuid5

from local_home.contracts import Json
from local_home.json_files import read_json, write_json
from store import Store

logger = logging.getLogger(__name__)
LINES = UUID("5f1d5c1e-6d0e-4c55-9f0b-3d1f0f0a7a51")
# The page shows this many, and the cloud keeps KEPT.
SHOWN = 500
KEPT = 1000
BATCH = 200
# The clocks of two computers, and the time that a command takes.
SAME = 30
# The reason of a change may be found some seconds after it.
SETTLED = 60
# At most one batch in this time.
EVERY = 15 * 60
# The home computer tells first. The others tell only of what it did not hear.
COVERED = 20 * 60
STATES = {"on": "on", "timer": "on", "off": "off"}


@dataclass(frozen=True)
class Line:
    id: str
    device: str
    name: str
    action: str
    result: str
    at: float
    cause: str | None
    seconds: int | None
    # "this" computer, the "home" computer or an "other" one.
    place: str
    computer: str
    shared: bool

    @property
    def command(self) -> bool:
        return self.result != "observed"

    @property
    def state(self) -> str | None:
        """The state that the device came to."""
        return None if self.result == "failed" else STATES.get(self.action)

    @property
    def knowledge(self) -> int:
        if self.command:
            return 4
        return {"unseen": 0, None: 1, "person": 2}.get(self.cause, 3)


@dataclass
class Change:
    """What one or more computers told of the same thing."""

    lines: list[Line] = field(default_factory=list)

    def also(self, line: Line) -> bool:
        """Whether the line may tell of this change: no computer tells of a change twice."""
        return not any(
            other.computer == line.computer or (other.command and line.command) for other in self.lines
        ) and any(abs(other.at - line.at) <= SAME for other in self.lines)

    def view(self) -> Json:
        best = max(self.lines, key=lambda line: (line.knowledge, not line.shared, line.place == "home", line.id))
        return {
            "id": best.id,
            "device_id": best.device,
            "name": best.name,
            "action": best.action,
            "result": best.result,
            "at": best.at,
            "cause": best.cause,
            "seconds": next((line.seconds for line in (best, *self.lines) if line.seconds is not None), None),
            "place": best.place,
        }


def joined(lines: Iterable[Line]) -> list[Change]:
    changes: list[Change] = []
    devices: dict[str, list[Change]] = {}
    for line in sorted(lines, key=lambda line: (line.at, line.id)):
        if line.state is None:
            changes.append(Change([line]))
            continue
        earlier = devices.setdefault(line.device, [])
        found = None
        if line.cause == "unseen":
            # Noticed late. If the others heard how the device came to this state, there is nothing to add.
            if earlier and earlier[-1].lines[0].state == line.state:
                found = earlier[-1]
        else:
            near = [change for change in earlier[-6:] if change.lines[0].state == line.state and change.also(line)]
            found = min(near, key=lambda change: abs(change.lines[0].at - line.at), default=None)
        if found is None:
            found = Change()
            changes.append(found)
            earlier.append(found)
        found.lines.append(line)
    return changes


def own_line(row: Json) -> Line:
    at = round(row["at"] * 1000)
    return Line(
        id=str(uuid5(LINES, f"{row['id']}/{row['device_id']}/{row['action']}/{at}")),
        device=row["device_id"],
        name=row["name"],
        action=row["action"],
        result=row["result"],
        at=at / 1000,
        cause=row["cause"],
        seconds=row["seconds"],
        place="this",
        computer="this",
        shared=False,
    )


def shared_line(row: Json, names: dict[str, str]) -> Line:
    return Line(
        id=row["id"],
        device=row["device"],
        name=names.get(row["device"]) or row["name"],
        action=row["action"],
        result=row["result"],
        at=row["at"] / 1000,
        cause=row["cause"],
        seconds=row["seconds"],
        place=row["place"],
        computer="this" if row["place"] == "this" else row["computer"],
        shared=True,
    )


class SharedLog:
    def __init__(self, directory: Path, store: Store) -> None:
        self.store = store
        self.cloud = directory / "switcher-log-cloud.json"
        self.outbox = directory / "switcher-log-outbox.json"
        self.projection: Json = {}
        self.stamp: tuple[int, int] | None = None
        self.started = time.time()
        self.offered: set[str] = set()
        self.offered_at = float("-inf")

    def read(self) -> Json:
        """What the home knows, or nothing while this computer shares with no home."""
        try:
            stat = self.cloud.stat()
        except FileNotFoundError:
            self.projection, self.stamp = {}, None
            return self.projection
        stamp = (stat.st_mtime_ns, stat.st_size)
        if stamp != self.stamp:
            self.stamp = stamp
            try:
                self.projection = read_json(self.cloud, {})
            except (OSError, ValueError) as error:
                # The log of this computer is shown without it, and Platform writes the file again.
                logger.warning("Could not read the log of the home (%s)", type(error).__name__)
        return self.projection

    def lines(self) -> tuple[list[Line], list[Line]]:
        rows = self.read().get("rows", [])
        names: dict[str, str] = {row["id"]: row["alias"] or row["name"] for row in self.store.devices()} if rows else {}
        return [own_line(row) for row in self.store.history()], [shared_line(row, names) for row in rows]

    def history(self) -> Json:
        own, shared = self.lines()
        here = {line.id for line in own}
        changes = joined([*own, *(line for line in shared if line.id not in here)])
        views = sorted((change.view() for change in changes), key=lambda view: (view["at"], view["id"]), reverse=True)
        return {"events": views[:SHOWN], "shared": "scope" in self.projection}

    def waiting(self, now: float) -> list[Line]:
        """What the home should know and was not told by anybody, oldest first."""
        own, shared = self.lines()
        since = self.store.log_since(self.projection["scope"], now)
        if len(shared) >= KEPT:
            # The cloud would drop these at once.
            since = max(since, min(line.at for line in shared))
        told = {line.id for line in shared}
        first = self.projection.get("rank", 0) == 0
        waiting = []
        for change in joined([*(line for line in own if line.id not in told), *shared]):
            known = max((line.knowledge for line in change.lines if line.shared), default=-1)
            for line in change.lines:
                if line.shared or line.knowledge <= known or line.result == "pending" or line.at <= since:
                    continue
                covered = now - max(line.at, self.started) >= COVERED
                if now - line.at >= SETTLED and (line.command or first or covered):
                    waiting.append(line)
        return sorted(waiting, key=lambda line: line.at)

    def offer(self) -> None:
        """Hand Platform the next batch, unless it still holds one or it is too early for another."""
        if "scope" not in self.read():
            return
        batch = self.waiting(time.time())[:BATCH]
        ids = {line.id for line in batch}
        full = len(self.offered) == BATCH
        if ids <= self.offered or not (full or time.monotonic() - self.offered_at >= EVERY):
            return
        events = [
            {
                "id": line.id,
                "device": line.device,
                "name": line.name[:100] or line.device,
                "action": line.action,
                "result": line.result,
                "at": round(line.at * 1000),
                "cause": line.cause,
                "seconds": line.seconds,
            }
            for line in batch
        ]
        write_json(self.outbox, {"format": 1, "scope": self.projection["scope"], "events": events})
        self.offered, self.offered_at = ids, time.monotonic()

    async def share(self) -> None:
        failing = False
        while True:
            await asyncio.sleep(30)
            try:
                self.offer()
                failing = False
            except (OSError, ValueError, KeyError, sqlite3.Error) as error:
                if not failing:
                    logger.warning("Could not share the Switcher log (%s)", type(error).__name__)
                failing = True

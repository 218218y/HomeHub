import asyncio
from collections.abc import Callable, Iterator, Sequence, Set
from copy import deepcopy
from datetime import UTC, date, datetime, timedelta
from itertools import combinations
from time import monotonic, time
from typing import NamedTuple
from zoneinfo import ZoneInfo

from .command_state import retryable_before_dispatch
from .contracts import (
    Action,
    Conflicts,
    Guard,
    Json,
    Matches,
    ResolveAction,
    ScheduleController,
    ScheduleStore,
    no_beat,
)
from .household_schedules import HouseholdSchedules
from .task_lifecycle import cancel_tasks

ZONE = ZoneInfo("Asia/Jerusalem")
START_GRACE = 12
RETRY_WINDOW = 55
HISTORY_WINDOW = 86400


class Event(NamedTuple):
    stamp: float
    action: Action
    edge: str
    # A range shutdown that was moved out of a clock-change gap.
    deferred: bool


# A receipt, the revision of the schedule that claimed it, and its action, when there still is one.
type Claimed = tuple[Json, str, Action | None]
type Selected = tuple[Json, str, Action]


def wall_time(value: datetime) -> float | None:
    if value.tzinfo is not None:
        raise ValueError("התאריך והשעה צריכים להיות לפי שעון ישראל")
    local = value.replace(tzinfo=ZONE, fold=0)
    if local.astimezone(UTC).astimezone(ZONE).replace(tzinfo=None) != value:
        return None
    return local.timestamp()


def event_time(value: datetime) -> float | None:
    return value.timestamp() if value.tzinfo is not None else wall_time(value)


def edge_time(item: Json, edge: str, local: datetime) -> tuple[float | None, bool]:
    """Return the instant of a recurring edge and whether it left a clock-change gap.

    A start that does not exist is skipped together with its end, which would
    otherwise switch off something this range never switched on. An end that does
    not exist moves to the first minute after the gap: a range that started must
    never lose its shutdown.
    """
    if edge != "end":
        return wall_time(local), False
    opened = local.date() - timedelta(days=item["end"] < item["time"])
    if wall_time(datetime.fromisoformat(f"{opened}T{item['time'][:5]}")) is None:
        return None, False
    stamp = wall_time(local)
    if stamp is not None:
        return stamp, False
    for minutes in range(1, 24 * 60):
        stamp = wall_time(local + timedelta(minutes=minutes))
        if stamp is not None:
            return stamp, True
    return None, False


def occurrence_pattern(item: Json) -> Iterator[tuple[int, str, date | None, Action, str]]:
    if item["kind"] == "once":
        moment = datetime.fromisoformat(item["at"])
        if moment.tzinfo:
            moment = moment.astimezone(ZONE)
        yield moment.weekday(), moment.strftime("%H:%M"), moment.date(), item["action"], "start"
        return
    for day in item["days"]:
        yield day, item["time"][:5], None, item["action"], "start"
        if item["kind"] == "range":
            overnight = item["end"] < item["time"]
            yield (day + overnight) % 7, item["end"][:5], None, item.get("end_action", {"power": 0}), "end"


def pattern(item: Json) -> Iterator[tuple[int, str, date | None, Action]]:
    for day, clock, exact, action, _edge in occurrence_pattern(item):
        yield day, clock, exact, action


def overlapping(a: Json, b: Json, actions_conflict: Conflicts) -> bool:
    if not a["enabled"] or not b["enabled"] or not set(a["devices"]).intersection(b["devices"]):
        return False
    for day, clock, exact, action in pattern(a):
        for other_day, other_clock, other_exact, other_action in pattern(b):
            if day != other_day or clock != other_clock or (exact and other_exact and exact != other_exact):
                continue
            if exact or other_exact:
                day_of_both = exact or other_exact
                first = (
                    event_time(datetime.fromisoformat(a["at"]))
                    if exact
                    else wall_time(datetime.fromisoformat(f"{day_of_both}T{clock}"))
                )
                second = (
                    event_time(datetime.fromisoformat(b["at"]))
                    if other_exact
                    else wall_time(datetime.fromisoformat(f"{day_of_both}T{other_clock}"))
                )
                if first is None or second is None or int(first) // 60 != int(second) // 60:
                    continue
            if actions_conflict(action, other_action):
                return True
    return False


def next_event(item: Json, after: float) -> Event | None:
    if not item["enabled"]:
        return None
    if item["paused_until"]:
        resume = wall_time(datetime.fromisoformat(item["paused_until"]))
        if resume is not None:
            after = max(after, resume - 0.001)
    base = datetime.fromtimestamp(after, ZONE).date()
    choices = []
    for day, clock, exact, action, edge in occurrence_pattern(item):
        candidate = exact or base + timedelta(days=(day - base.weekday()) % 7)
        for weeks in range(1 if exact else 3):
            local = datetime.fromisoformat(f"{candidate + timedelta(weeks=weeks)}T{clock}")
            if exact:
                stamp, deferred = event_time(datetime.fromisoformat(item["at"])), False
            else:
                stamp, deferred = edge_time(item, edge, local)
            if stamp is not None and stamp > after:
                choices.append(Event(stamp, action, edge, deferred))
                break
    # A deferred end can land on the same rule's next start; the start wins.
    return min(choices, key=lambda choice: (choice.stamp, choice.edge != "start"), default=None)


def next_occurrence(item: Json, after: float) -> tuple[float, Action, str] | None:
    event = next_event(item, after)
    return event[:3] if event else None


def next_run(item: Json, after: float) -> tuple[float, Action] | None:
    occurrence = next_occurrence(item, after)
    return occurrence[:2] if occurrence else None


class Scheduler:
    def __init__(
        self,
        store: ScheduleStore,
        controller: ScheduleController,
        actions_conflict: Conflicts,
        *,
        is_shutdown: Callable[[Action], bool],
        resolve_action: ResolveAction = dict,
        household: HouseholdSchedules | None = None,
    ) -> None:
        self.store, self.controller = store, controller
        self.actions_conflict = actions_conflict
        self.is_shutdown = is_shutdown
        self.resolve_action = resolve_action
        self.household = household
        self.active: set[asyncio.Task[None]] = set()
        self.latest: dict[str, float] = {}
        self.failure: BaseException | None = None

    async def run(self, beat: Callable[[], None] = no_beat) -> None:
        self.failure = None
        self.store.recover()
        self.controller.changed()
        try:
            while True:
                if self.failure is not None:
                    raise self.failure
                if self.household:
                    self.household.reconcile()
                self.tick(time())
                beat()
                await asyncio.sleep(1)
        finally:
            await cancel_tasks(self.active)

    def finished(self, task: asyncio.Task[None]) -> None:
        self.active.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            self.failure = error

    def occurrences(self, item: Json, now: float) -> Iterator[Event]:
        event = next_event(item, item["cursor"])
        while event is not None and event.stamp <= now:
            yield event
            # Retain the first missed occurrence, then process at most the
            # last day of recurring occurrences after a long outage.
            event = next_event(item, max(event.stamp, now - HISTORY_WINDOW))

    def tick(self, now: float) -> None:
        due: dict[str, list[Claimed]] = {}
        deferred: set[str] = set()
        changed = False
        latest: dict[str, float] = {}
        sampled_at = monotonic()
        with self.store.transaction():
            for identity, item in self.store.all("schedules").items():
                skip = item.get("skip")
                cursor = item["cursor"]
                for stamp, action, _edge, moved in self.occurrences(item, now):
                    cursor = stamp
                    if skip == stamp:
                        status = "skipped"
                    elif now - stamp <= START_GRACE or (now - stamp < RETRY_WINDOW and self.is_shutdown(action)):
                        status = "sending"
                    else:
                        status = "missed"
                    for device in item["devices"]:
                        if status != "skipped" and now - stamp < RETRY_WINDOW:
                            latest[device] = max(stamp, latest.get(device, stamp), self.latest.get(device, stamp))
                        receipt_id = f"{identity}/{stamp}/{device}"
                        if self.store.get("history", receipt_id):
                            continue
                        receipt = {
                            "id": receipt_id,
                            "schedule": identity,
                            "name": item["name"],
                            "device": device,
                            "time": stamp,
                            "status": status,
                            "action": action,
                        }
                        self.store.record(receipt_id, receipt)
                        if status == "sending":
                            if moved:
                                deferred.add(receipt_id)
                            # Resolve and freeze the action at claim time, inside the
                            # same transaction as its receipt and schedule cursor.
                            # Profile edits apply to the next claimed occurrence.
                            due.setdefault(device, []).append(
                                (receipt, item["revision"], deepcopy(self.resolve_action(action)))
                            )
                if cursor != item["cursor"]:
                    self.store.put(
                        "schedules",
                        identity,
                        {**item, "cursor": cursor, "skip": skip if skip is not None and skip > cursor else None},
                    )
                    changed = True
        # Publish supersession only after the durable cursor and receipts commit.
        self.latest.update(latest)
        for device, commands in due.items():
            stamp = max(receipt["time"] for receipt, _, _ in commands)
            generation = self.controller.generations.get(device, 0)
            deadline = sampled_at + max(0.0, stamp + RETRY_WINDOW - now)
            task = asyncio.create_task(self.execute(device, stamp, generation, commands, deadline, deferred))
            self.active.add(task)
            task.add_done_callback(self.finished)
        if changed:
            self.controller.changed()

    async def execute(
        self,
        device: str,
        stamp: float,
        generation: int,
        commands: Sequence[Claimed],
        deadline: float,
        deferred: Set[str] = frozenset(),
    ) -> None:
        def eligible(receipt: Json, revision: str) -> bool:
            current = self.store.get("schedules", receipt["schedule"])
            now = time()
            return bool(
                current
                and current["enabled"]
                and current["revision"] == revision
                and receipt["time"] <= now < receipt["time"] + RETRY_WINDOW
                and monotonic() < deadline
            )

        def superseded() -> bool:
            return (
                self.latest.get(device) != stamp
                or self.controller.generations.get(device, 0) != generation
                or self.controller.last_override.get(device, 0) > stamp
            )

        def yields(receipt: Json, action: Action | None) -> bool:
            # A shutdown moved out of a clock gap gives way to a rule that the
            # user actually placed in that minute, for as long as that rule stands.
            return (
                receipt["id"] in deferred
                and action is not None
                and any(
                    other["id"] not in deferred
                    and other["time"] // 60 == receipt["time"] // 60
                    and eligible(other, revision)
                    and fields is not None
                    and self.actions_conflict(action, fields)
                    for other, revision, fields in commands
                )
            )

        def select() -> list[Selected]:
            selected: list[Selected] = []
            for receipt, revision, action in commands:
                identity = receipt["id"]
                if not eligible(receipt, revision):
                    results.setdefault(identity, "canceled")
                elif superseded() or receipt["time"] < stamp or yields(receipt, action):
                    results[identity] = "superseded"
                elif action is None:
                    results[identity] = "unsupported"
                else:
                    selected.append((receipt, revision, action))
            return selected

        results: dict[str, str] = {}
        # Told apart from a schedule that was changed or left to another computer.
        unreached = False
        for delay in (0, 4, 12):
            if delay:
                await asyncio.sleep(delay)
            relevant = select()
            outcome = "canceled"
            while relevant:
                if any(self.actions_conflict(first[2], second[2]) for first, second in combinations(relevant, 2)):
                    for receipt, _, _ in relevant:
                        results[receipt["id"]] = "conflict"
                    break

                def guard(relevant: Sequence[Selected] = relevant) -> bool:
                    return not superseded() and all(eligible(r, rev) for r, rev, _ in relevant)

                action: Action = {}
                for _, _, fields in relevant:
                    action.update(fields)
                matches: Matches | None = None

                def report(predicate: Matches) -> None:
                    nonlocal matches
                    matches = predicate

                if self.household and self.household.enabled:
                    permit = await self.household.claim(device, stamp, action, relevant)
                    if permit is None:
                        outcome = "canceled"
                        unreached = not self.controller.reachable(device)
                    else:
                        identity, until = permit

                        def permitted(until: float = until, guard: Guard = guard) -> bool:
                            return monotonic() < until and guard()

                        outcome = "unknown"
                        try:
                            outcome = await self.controller.command(
                                device,
                                action,
                                guard=permitted,
                                report=report,
                            )
                        finally:
                            # A person who changed the device in the meantime is not a failure of the schedule.
                            replaced = outcome == "canceled" and superseded()
                            self.household.finish(identity, "superseded" if replaced else outcome)
                    # A shared permit is consumed before sending; another
                    # computer may already have it even if we got no reply.
                    for receipt, _, fields in relevant:
                        results[receipt["id"]] = "verified" if matches and matches(fields) else outcome
                    break
                outcome = await self.controller.command(device, action, guard=guard, report=report)
                for receipt, _, fields in relevant:
                    results[receipt["id"]] = "verified" if matches and matches(fields) else outcome
                if outcome != "canceled":
                    break
                remaining = select()
                if not remaining or remaining == relevant:
                    break
                relevant = remaining
            # Only outcomes that establish no write was sent can be retried.
            if (self.household and self.household.enabled) or not retryable_before_dispatch(outcome) or superseded():
                break

        with self.store.transaction():
            for receipt, _, _ in commands:
                status = results.get(receipt["id"], "canceled")
                missing = {"unreached": True} if unreached and status == "canceled" else {}
                self.store.record(receipt["id"], {**receipt, "status": status, **missing})
        self.controller.changed()

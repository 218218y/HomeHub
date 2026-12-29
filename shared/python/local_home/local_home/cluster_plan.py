"""Compile a read-only occurrence plan using a component's existing schedule rules."""

import json
import sys
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence, Set
from datetime import UTC, datetime, timedelta
from itertools import combinations
from math import isfinite
from uuid import UUID

from .contracts import Action, Conflicts, Json
from .household_schedules import Normalize
from .scheduler import RETRY_WINDOW, START_GRACE, next_event


def _uuid(value: object) -> str:
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("Invalid canonical identity")
    return value


def _utc(value: str) -> float:
    timestamp = datetime.fromisoformat(value)
    if timestamp.utcoffset() != timedelta(0):
        raise ValueError("Planning timestamps must be in UTC")
    return timestamp.timestamp()


def _iso(stamp: float) -> str:
    return datetime.fromtimestamp(stamp, UTC).isoformat(timespec="microseconds").removesuffix("+00:00") + "Z"


def _rows(snapshot: Json) -> dict[str, Json]:
    rows, cursor = snapshot["items"], snapshot["cursor"]
    if not isinstance(rows, list) or type(cursor) is not int or cursor < 0:
        raise ValueError("Invalid configuration snapshot")
    result: dict[str, Json] = {}
    for row in rows:
        identity = _uuid(row["id"])
        if (
            identity in result
            or type(row["revision"]) is not int
            or not 1 <= row["revision"] <= cursor
            or not isinstance(row["value"], dict)
        ):
            raise ValueError("Invalid configuration snapshot row")
        result[identity] = row
    return result


def _schedule(item: Json, devices: Mapping[str, str], normalize: Normalize) -> tuple[Json, float | None]:
    form = item["value"]
    targets = form["devices"]
    if (
        not isinstance(targets, list)
        or not targets
        or len(set(targets)) != len(targets)
        or any(target not in devices for target in targets)
        or type(form["enabled"]) is not bool
    ):
        raise ValueError("Invalid planned device binding")
    skip = form["skipUtc"]
    if skip is not None and (type(skip) not in (float, int) or not isfinite(skip)):
        raise ValueError("Invalid planned skip occurrence")
    local = {key: form[key] for key in ("name", "days", "time", "end", "at", "enabled", "action")}
    local.update(kind=form["cadence"], paused_until=form["pausedUntil"])
    if "profile" in form and form["profile"] is not None:
        local["profile"] = _uuid(form["profile"])
    return normalize(local, [devices[target] for target in targets]), skip


def _group_occurrences(
    events: Sequence[Json], actions_conflict: Conflicts
) -> tuple[list[Json], list[Json], list[Json]]:
    minutes: defaultdict[tuple[str, str], list[Json]] = defaultdict(list)
    for event in events:
        if not event["skipped"]:
            minutes[event["deviceId"], event["occurrenceUtc"][:16]].append(event)

    conflicts: list[Json] = []
    operations: list[Json] = []
    blocked: set[tuple[str, str]] = set()
    for (device, minute), entries in minutes.items():
        if any(actions_conflict(left["action"], right["action"]) for left, right in combinations(entries, 2)):
            conflicts.append(
                {
                    "deviceId": device,
                    "minuteUtc": minute + ":00Z",
                    "scheduleIds": sorted({event["scheduleId"] for event in entries}),
                }
            )
            blocked.add((device, minute))
            continue
        by_instant: defaultdict[str, list[Json]] = defaultdict(list)
        for event in entries:
            by_instant[event["occurrenceUtc"]].append(event)
        for stamp, same_time in by_instant.items():
            action: Action = {}
            for event in same_time:
                action.update(event["action"])
            operations.append(
                {
                    "deviceId": device,
                    "occurrenceUtc": stamp,
                    "action": action,
                    "dispatchDeadlineUtc": same_time[0]["dispatchDeadlineUtc"],
                    "startGraceSeconds": min(event["startGraceSeconds"] for event in same_time),
                    "members": [
                        {
                            key: event[key]
                            for key in ("scheduleId", "edge", "definitionRevision", "profileId", "profileRevision")
                        }
                        for event in same_time
                    ],
                }
            )
    eligible = [
        event for event in events if event["skipped"] or (event["deviceId"], event["occurrenceUtc"][:16]) not in blocked
    ]
    operations.sort(key=lambda operation: (operation["occurrenceUtc"], operation["deviceId"]))
    return conflicts, eligible, operations


def _without_superseded_deferrals(
    events: Sequence[Json], deferred: Set[tuple[str, str, str]], actions_conflict: Conflicts
) -> list[Json]:
    """Drop a shutdown moved out of a clock gap when a placed rule claims that minute."""

    def moved(event: Json) -> bool:
        return (event["scheduleId"], event["deviceId"], event["occurrenceUtc"]) in deferred

    def superseded(event: Json) -> bool:
        return moved(event) and any(
            not moved(other)
            and not other["skipped"]
            and other["deviceId"] == event["deviceId"]
            and other["occurrenceUtc"][:16] == event["occurrenceUtc"][:16]
            and actions_conflict(event["action"], other["action"])
            for other in events
        )

    return [event for event in events if not superseded(event)]


def compile_plan(
    request: Json,
    adapter: str,
    *,
    normalize: Normalize,
    actions_conflict: Conflicts,
    is_shutdown: Callable[[Action], bool],
    parse_profile: Callable[[Json], Action] | None = None,
) -> Json:
    definitions = request["definitions"]
    if definitions["adapter"] != adapter:
        raise ValueError("Configuration is for a different adapter")
    after, through = _utc(request["afterUtc"]), _utc(request["throughUtc"])
    if not 0 < through - after <= timedelta(days=8).total_seconds():
        raise ValueError("Plan interval must be positive and no longer than eight days")
    devices = {
        key: row["value"]["vendorRef"]
        for key, row in _rows(request["catalog"]).items()
        if row["value"]["adapter"] == adapter
    }
    if len(set(devices.values())) != len(devices):
        raise ValueError("Duplicate vendor identities in catalog")
    rows = _rows(definitions)
    profiles = {
        key: (parse_profile(row["value"]), row["revision"])
        for key, row in rows.items()
        if parse_profile and row["kind"] == "profile"
    }
    rules = []
    for identity, row in rows.items():
        if row["kind"] != "schedule":
            continue
        schedule, skip = _schedule(row, devices, normalize)
        profile_id = schedule["action"].get("profile")
        if profile_id is not None and profile_id not in profiles:
            raise ValueError("Planned schedule profile is missing")
        rules.append((identity, row, schedule, skip))
        if len(rules) > 512:
            raise ValueError("Plan exceeded the lab schedule limit")

    occurrences: list[Json] = []
    deferred: set[tuple[str, str, str]] = set()
    for schedule_id, row, rule, skip in rules:
        event = next_event(rule, after)
        while event is not None and event.stamp <= through:
            stamp, raw_action, edge, moved = event
            profile_id = raw_action.get("profile")
            action, profile_revision = profiles[profile_id] if profile_id is not None else (raw_action, None)
            for device_id in sorted(row["value"]["devices"]):
                if moved:
                    deferred.add((schedule_id, device_id, _iso(stamp)))
                occurrences.append(
                    {
                        "scheduleId": schedule_id,
                        "deviceId": device_id,
                        "occurrenceUtc": _iso(stamp),
                        "edge": edge,
                        "definitionRevision": row["revision"],
                        "profileId": profile_id,
                        "profileRevision": profile_revision,
                        "skipped": stamp == skip,
                        "startGraceSeconds": RETRY_WINDOW if is_shutdown(raw_action) else START_GRACE,
                        "dispatchDeadlineUtc": _iso(stamp + RETRY_WINDOW),
                        "action": dict(action),
                    }
                )
                if len(occurrences) > 10000:
                    raise ValueError("Plan exceeded the lab occurrence limit")
            event = next_event(rule, stamp)
    occurrences = _without_superseded_deferrals(occurrences, deferred, actions_conflict)
    occurrences.sort(key=lambda item: (item["occurrenceUtc"], item["deviceId"], item["scheduleId"], item["edge"]))
    conflicts, eligible, operations = _group_occurrences(occurrences, actions_conflict)
    return {
        "adapter": adapter,
        "definitionCursor": definitions["cursor"],
        "catalogCursor": request["catalog"]["cursor"],
        "conflicts": conflicts,
        "occurrences": eligible,
        "operations": operations,
    }


def plan_from_stdin(plan: Callable[[Json], Json]) -> int:
    try:
        payload = sys.stdin.buffer.read(393217)
        if len(payload) > 393216:
            raise ValueError("Plan input exceeded the lab size limit")
        print(json.dumps(plan(json.loads(payload))))
    except (AttributeError, KeyError, OverflowError, TypeError, ValueError):
        print(
            "Invalid HomeHub plan input. Review the synchronized catalog, definitions and UTC plan window.",
            file=sys.stderr,
        )
        return 1
    return 0

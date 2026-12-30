"""Rows of an application's own data that the computers of the home share.

The application keeps its data and says what it changed. Platform carries the changes to the cloud
and brings back the cloud's rows, with a receipt for every change that the cloud has decided on.
"""

import os
from collections.abc import Callable, Mapping
from pathlib import Path
from time import time
from typing import NamedTuple
from uuid import uuid4

from .contracts import Json

# How long the cloud's copy is trusted after Platform confirmed that it is the latest one.
TRUSTED = 15
# Computers after the second do not wait longer than it, so that somebody always acts in time.
LAST_RANK = 2


def shared_home(cloud: Path) -> bool:
    """Whether this computer belongs to a home that shares data, even if the cloud was not read yet."""
    if cloud.exists():
        return True
    state = os.getenv("HOMEHUB_CLUSTER_STATE")
    return state is not None and any(
        (Path(state) / name).exists()
        for name in ("cluster-replica.json", "cluster-enrollment.json", "cluster-shadow.json")
    )


def trusted(projection: Json) -> bool:
    return abs(time() * 1000 - projection.get("readAt", 0)) <= TRUSTED * 1000


def rank(projection: Json) -> int:
    """How many computers act before this one. The home computer is the first."""
    return min(LAST_RANK, projection.get("rank", 0))


class Merged(NamedTuple):
    state: Json
    # Rows that this computer takes from the cloud. None is a row that was cleared.
    taken: dict[str, Json | None]


def merge_rows(
    state: Json,
    projection: Json,
    local: Mapping[str, Json],
    known: Callable[[str], bool],
    current: Callable[[Json | None], Json | None] = lambda value: value,
) -> Merged | None:
    """Joins the rows here with the cloud's. Answers None if the rows here belong to another home.

    `known` tells whether a row concerns this computer, and `current` drops what has expired from a value.
    """
    scope = projection["scope"]
    if state.get("scope") not in (None, scope):
        # Never publish a former home's data into a new home.
        return None
    items, processed = projection["items"], projection["processed"]
    baseline = dict(state.get("baseline", {}))
    pending = dict(state.get("pending", {}))
    conflicts = dict(state.get("conflicts", {}))
    revisions = state.get("revisions", {})
    taken: dict[str, Json | None] = {}
    for key in sorted(set(local) | set(baseline) | set(items) | set(pending)):
        if not known(key):
            continue
        value = local.get(key)
        previous = current(baseline.get(key))
        remote = items.get(key, {"revision": 0, "value": None})
        cloud = current(remote["value"])
        edit = pending.get(key)
        if value != previous and (key in baseline or value is not None) and (edit is not None or value != cloud):
            pending[key] = edit = {
                "value": value,
                "editId": str(uuid4()),
                "baseRevision": edit["baseRevision"]
                if edit
                else revisions.get(key, remote["revision"] if previous is None else 0),
                "priorEdit": edit["editId"] if edit else None,
                "editScope": scope,
            }
            conflicts.pop(key, None)
        receipt = processed.get(key, {})
        if edit and receipt.get("editId") == edit["editId"]:
            if receipt.get("conflict"):
                conflicts[key] = edit["value"]
            pending.pop(key, None)
            edit = None
        if not edit and cloud != value:
            taken[key] = value = cloud
        baseline[key] = value
    return Merged(
        {
            "scope": scope,
            "baseline": baseline,
            "pending": pending,
            "conflicts": conflicts,
            "revisions": {key: row["revision"] for key, row in items.items()},
        },
        taken,
    )

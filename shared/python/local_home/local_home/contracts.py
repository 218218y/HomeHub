"""What the shared schedule code needs from the application that uses it."""

from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import Any, Protocol

# A row or a document whose fields were checked where it entered the application.
type Json = dict[str, Any]
# The settings that one command changes, by the names of the application.
type Action = dict[str, Any]
type Guard = Callable[[], bool]
# Says whether what the device reports after a command agrees with these fields.
type Matches = Callable[[Action], bool]
type Report = Callable[[Matches], None]
type Conflicts = Callable[[Action, Action], bool]
# An action that names a saved profile becomes the settings of the profile, or None when it is gone.
type ResolveAction = Callable[[Action], Action | None]


def no_beat() -> None:
    """The heartbeat of a loop that nobody supervises."""


class ScheduleStore(Protocol):
    def transaction(self) -> AbstractContextManager[None]: ...
    def all(self, table: str, /) -> dict[str, Json]: ...
    def get(self, table: str, identity: str, /) -> Json | None: ...
    def put(self, table: str, identity: str, value: Json, /) -> None: ...
    def remove(self, table: str, identity: str, /) -> None: ...
    def record(self, identity: str, receipt: Json, /) -> None: ...
    def recover(self) -> None: ...


class ScheduleController(Protocol):
    # Both are counted by the application at every manual or external change of a device.
    generations: dict[str, int]
    last_override: dict[str, float]

    def changed(self) -> None: ...
    def reachable(self, device: str, /) -> bool: ...
    async def command(
        self, device: str, action: Action, /, guard: Guard | None = None, *, report: Report | None = None
    ) -> str: ...

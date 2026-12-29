import asyncio
from collections.abc import Awaitable, Callable, Iterable, Iterator
from dataclasses import dataclass
from enum import StrEnum
from typing import TypedDict

from .contracts import Json


class CommandState(StrEnum):
    ACCEPTED = "accepted"
    SENT = "sent"
    ACKNOWLEDGED = "acknowledged"
    VERIFIED = "verified"
    PARTIAL = "partial"
    UNCERTAIN = "uncertain"
    REJECTED = "rejected"


@dataclass
class CommandAttempt:
    """Dispatch progress of one logical operation, including multi-write commands."""

    state: CommandState = CommandState.ACCEPTED
    writes: int = 0

    async def send(self, write: Callable[[], Awaitable[object]]) -> None:
        # Mark before awaiting. A dropped connection after this point may hide a write.
        self.writes += 1
        self.state = CommandState.SENT
        try:
            await write()
        except (Exception, asyncio.CancelledError):
            self.state = CommandState.UNCERTAIN
            raise
        self.state = CommandState.ACKNOWLEDGED

    def reject(self) -> None:
        self.state = CommandState.REJECTED

    def verify(self) -> None:
        if self.state != CommandState.REJECTED:
            self.state = CommandState.VERIFIED

    def finish(self, *, uncertain: str = "unverified", rejected: str = "failed") -> str:
        if self.state == CommandState.VERIFIED:
            return self.state.value
        if self.state == CommandState.REJECTED:
            return rejected
        self.state = CommandState.UNCERTAIN
        return uncertain


@dataclass(frozen=True)
class Readback[T]:
    value: T | None
    matched: bool
    failed: bool = False


async def verify_readback[T](
    read: Callable[[], Awaitable[T]],
    matches: Callable[[T], bool],
    *,
    delays: Iterable[float],
    errors: tuple[type[Exception], ...],
    stop_on_error: bool = False,
) -> Readback[T]:
    """Retry observation only. The actuator write is owned by the caller."""
    value = None
    for delay in delays:
        await asyncio.sleep(delay)
        try:
            value = await read()
        except errors:
            if stop_on_error:
                return Readback(value, False, failed=True)
            continue
        if matches(value):
            return Readback(value, True)
    return Readback(value, False)


def retryable_before_dispatch(status: str) -> bool:
    return status in {"offline", "busy"}


class CommandOutcome(TypedDict):
    state: CommandState
    code: str
    retryable: bool


def command_outcome(code: str, *, state: CommandState | None = None) -> CommandOutcome:
    if state is None:
        state = receipt_state(code)
    if state is None:
        raise ValueError(f"Unsupported command result: {code}")
    return {
        "state": state,
        "code": code,
        "retryable": state is CommandState.REJECTED and retryable_before_dispatch(code),
    }


def recovered_receipts(
    receipts: Iterable[tuple[str, Json]], *, sending: str, uncertain: str
) -> Iterator[tuple[str, Json]]:
    # A process exit between sending and readback cannot tell us what the
    # hardware applied. Recovery records uncertainty without resending.
    uncertain = recovery_status(sending, uncertain)
    for identity, receipt in receipts:
        if receipt["status"] == sending:
            yield identity, {**receipt, "status": uncertain}


def receipt_state(status: str) -> CommandState | None:
    return {
        "accepted": CommandState.ACCEPTED,
        "pending": CommandState.ACCEPTED,
        "sending": CommandState.SENT,
        "sent": CommandState.SENT,
        "acknowledged": CommandState.ACKNOWLEDGED,
        "verified": CommandState.VERIFIED,
        "partial": CommandState.PARTIAL,
        "unknown": CommandState.UNCERTAIN,
        "unverified": CommandState.UNCERTAIN,
        "clean_reverted": CommandState.UNCERTAIN,
        "offline": CommandState.REJECTED,
        "busy": CommandState.REJECTED,
        "unsupported": CommandState.REJECTED,
        "channel_off": CommandState.REJECTED,
        "canceled": CommandState.REJECTED,
        "superseded": CommandState.REJECTED,
        "failed": CommandState.REJECTED,
    }.get(status)


def recovery_status(interrupted: str, uncertain: str) -> str:
    if receipt_state(interrupted) not in {CommandState.ACCEPTED, CommandState.SENT, CommandState.ACKNOWLEDGED}:
        raise ValueError("Unsupported interrupted command state")
    if receipt_state(uncertain) is not CommandState.UNCERTAIN:
        raise ValueError("Expected a persisted uncertain state")
    return uncertain

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from enum import StrEnum
from typing import Generic, TypeVar


class CommandState(StrEnum):
    ACCEPTED = "accepted"
    SENT = "sent"
    ACKNOWLEDGED = "acknowledged"
    VERIFIED = "verified"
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
        except Exception:
            self.state = CommandState.UNCERTAIN
            raise
        self.state = CommandState.ACKNOWLEDGED

    def reject(self):
        self.state = CommandState.REJECTED

    def verify(self):
        if self.state != CommandState.REJECTED:
            self.state = CommandState.VERIFIED

    def finish(self, *, uncertain="unverified", rejected="failed"):
        if self.state == CommandState.VERIFIED:
            return self.state.value
        if self.state == CommandState.REJECTED:
            return rejected
        self.state = CommandState.UNCERTAIN
        return uncertain


T = TypeVar("T")


@dataclass(frozen=True)
class Readback(Generic[T]):
    value: T | None
    matched: bool
    failed: bool = False


async def verify_readback(
    read: Callable[[], Awaitable[T]], matches: Callable[[T], bool], *,
    delays: Iterable[float], errors: tuple[type[Exception], ...], stop_on_error=False,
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


def retryable_before_dispatch(status):
    return status in {"offline", "busy"}


def recovered_receipts(receipts, *, sending, uncertain):
    # A process exit between sending and readback cannot tell us what the
    # hardware applied. Recovery records uncertainty without resending.
    uncertain = recovery_status(sending, uncertain)
    for identity, receipt in receipts:
        if receipt["status"] == sending:
            yield identity, {**receipt, "status": uncertain}


def receipt_state(status):
    return {
        "pending": CommandState.ACCEPTED,
        "sending": CommandState.SENT,
        "sent": CommandState.SENT,
        "acknowledged": CommandState.ACKNOWLEDGED,
        "verified": CommandState.VERIFIED,
        "unknown": CommandState.UNCERTAIN,
        "unverified": CommandState.UNCERTAIN,
    }.get(status)


def recovery_status(interrupted, uncertain):
    if receipt_state(interrupted) not in {CommandState.ACCEPTED, CommandState.SENT, CommandState.ACKNOWLEDGED}:
        raise ValueError("Unsupported interrupted command state")
    if receipt_state(uncertain) is not CommandState.UNCERTAIN:
        raise ValueError("Expected a persisted uncertain state")
    return uncertain

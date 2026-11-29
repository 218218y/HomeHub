from enum import StrEnum


class CommandState(StrEnum):
    ACCEPTED = "accepted"
    SENT = "sent"
    ACKNOWLEDGED = "acknowledged"
    VERIFIED = "verified"
    UNCERTAIN = "uncertain"
    REJECTED = "rejected"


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

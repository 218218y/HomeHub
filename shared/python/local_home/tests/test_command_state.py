import asyncio
import unittest
from unittest.mock import AsyncMock

from local_home.command_state import (
    CommandAttempt,
    CommandState,
    command_outcome,
    retryable_before_dispatch,
    verify_readback,
)


class CommandStateTests(unittest.IsolatedAsyncioTestCase):
    def test_public_outcomes_distinguish_dispatch_and_readback(self):
        for code, state, retryable in [
            ("offline", CommandState.REJECTED, True),
            ("canceled", CommandState.REJECTED, False),
            ("accepted", CommandState.ACCEPTED, False),
            ("sending", CommandState.SENT, False),
            ("acknowledged", CommandState.ACKNOWLEDGED, False),
            ("verified", CommandState.VERIFIED, False),
            ("partial", CommandState.PARTIAL, False),
            ("unverified", CommandState.UNCERTAIN, False),
        ]:
            with self.subTest(code=code):
                self.assertEqual(command_outcome(code), {"state": state, "code": code, "retryable": retryable})

    async def test_lost_ack_retries_readback_without_replaying_the_write(self):
        attempt = CommandAttempt()
        write = AsyncMock(side_effect=TimeoutError)
        with self.assertRaises(TimeoutError):
            await attempt.send(write)
        self.assertEqual(attempt.state, CommandState.UNCERTAIN)
        read = AsyncMock(side_effect=[TimeoutError, "applied"])
        observed = await verify_readback(read, lambda value: value == "applied",
                                         delays=(0, 0), errors=(TimeoutError,))
        self.assertTrue(observed.matched)
        attempt.verify()
        self.assertEqual(attempt.finish(), "verified")
        write.assert_awaited_once()
        self.assertEqual(read.await_count, 2)

    async def test_acknowledgement_requires_verification_and_rejection_stays_final(self):
        attempt = CommandAttempt()
        self.assertEqual(attempt.state, CommandState.ACCEPTED)

        async def send():
            self.assertEqual(attempt.state, CommandState.SENT)

        await attempt.send(send)
        self.assertEqual(attempt.state, CommandState.ACKNOWLEDGED)
        self.assertEqual(attempt.finish(), "unverified")
        self.assertFalse(retryable_before_dispatch("unverified"))
        self.assertTrue(retryable_before_dispatch("offline"))
        attempt.reject()
        attempt.verify()
        self.assertEqual(attempt.finish(), "failed")

    async def test_cancellation_leaves_dispatch_uncertain(self):
        attempt = CommandAttempt()
        with self.assertRaises(asyncio.CancelledError):
            await attempt.send(AsyncMock(side_effect=asyncio.CancelledError))
        self.assertEqual(attempt.state, CommandState.UNCERTAIN)
        self.assertEqual(attempt.finish(), "unverified")
        self.assertFalse(retryable_before_dispatch(attempt.finish()))

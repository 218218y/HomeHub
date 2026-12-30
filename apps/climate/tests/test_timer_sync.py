import json
import tempfile
import unittest
from pathlib import Path
from time import time
from unittest.mock import AsyncMock, patch

from backend import lan
from backend.store import Store
from backend.timer_sync import ALONE_AFTER, END_STEP
from test_climate import DEVICE, FakeUnit, controller_of, timer_turn

SCOPE = "the home"


class Cloud:
    """The rows of the home, with the rule of the real one: the first of two changes made at once stands."""

    def __init__(self):
        self.rows = {}
        self.edits = {}

    def carry(self, computer, *, fresh=True):
        """What Platform does for one computer: sends its changes and brings back the rows."""
        folder = computer.timers.cloud.parent
        edits = folder / "climate-timers-edits.json"
        processed = {}
        for key, edit in (json.loads(edits.read_text("utf-8")) if edits.exists() else {}).items():
            row = self.rows.get(key, {"revision": 0, "value": None})
            if edit["editId"] not in self.edits:
                stands = row["revision"] == edit["baseRevision"] or self.edits.get(edit["priorEdit"]) == row
                if stands:
                    row = self.rows[key] = {"value": edit["value"], "revision": row["revision"] + 1}
                self.edits[edit["editId"]] = row if stands else None
            processed[key] = {"editId": edit["editId"], "conflict": self.edits[edit["editId"]] is None}
        projection = {
            "scope": SCOPE,
            "items": self.rows,
            "processed": processed,
            "rank": computer.rank,
            "readAt": time() * 1000 if fresh else 0,
        }
        computer.timers.cloud.write_text(json.dumps(projection), "utf-8")


class SharedTimerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.unit = FakeUnit()
        self.enterContext(patch.object(lan.Session, "connect", AsyncMock(side_effect=lambda *_: self.unit)))
        self.cloud = Cloud()
        self.home, self.other = (self.computer(rank) for rank in (0, 1))

    def computer(self, rank):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = Store(folder / "store.db")
        self.addCleanup(store.db.close)
        controller = controller_of(store, folder)
        controller.rank = rank
        with store.transaction():
            store.put("devices", DEVICE, {"name": "סלון", "ip": "192.168.1.20", "version": 2})
        return controller

    async def share(self):
        for _ in range(3):
            for computer in (self.home, self.other):
                computer.share_timers()
                self.cloud.carry(computer)
                computer.share_timers()

    async def seen(self, *computers, **fields):
        self.unit.fields.update(fields)
        for computer in computers:
            computer.poll_after[DEVICE] = 0
            await computer.poll(DEVICE)

    def save(self, computer, **patch):
        with computer.store.transaction():
            computer.store.put("devices", DEVICE, {**computer.store.get("devices", DEVICE), **patch})

    def off_at(self, computer):
        return computer.device(DEVICE)["off_at"]

    async def test_a_timer_reaches_the_other_computers_and_ends_there_too(self):
        await self.share()
        await self.other.set_timer(DEVICE, 45)
        await self.share()
        self.assertEqual(self.off_at(self.home), self.off_at(self.other))
        self.assertAlmostEqual(self.off_at(self.home) - time(), 45 * 60, delta=2)
        await self.home.set_timer(DEVICE, 0)
        await self.share()
        self.assertIsNone(self.off_at(self.other))
        # A unit that was turned off ends the timer everywhere.
        await self.home.set_timer(DEVICE, 30)
        await self.share()
        await self.seen(self.home, Pow=0)
        await self.share()
        self.assertIsNone(self.off_at(self.other))
        self.assertIsNone(self.cloud.rows[f"timer:{DEVICE}"]["value"])

    async def test_the_home_computer_ends_the_run_and_another_covers_for_it(self):
        await self.home.set_timer(DEVICE, 30)
        await self.share()
        due = round(time()) - 2
        for computer in (self.home, self.other):
            self.save(computer, off_at=due)
        with patch("backend.controller.TimerSync.reconcile", return_value=[]):
            await timer_turn(self.other)
            self.assertEqual(self.unit.fields["Pow"], 1)
            await timer_turn(self.home)
            self.assertEqual(self.unit.fields["Pow"], 0)
            # The home computer is off: the next one does it a little later.
            self.unit.fields["Pow"] = 1
            self.save(self.other, off_at=due - END_STEP)
            await timer_turn(self.other)
        self.assertEqual(self.unit.fields["Pow"], 0)

    async def test_a_computer_that_does_not_know_the_present_state_waits(self):
        await self.home.set_timer(DEVICE, 30)
        await self.share()
        timers = self.home.timers
        self.cloud.carry(self.home, fresh=False)
        timers.awake_since = 0
        timers.reconcile()
        now = time()
        self.assertFalse(timers.turn(now - ALONE_AFTER + 5))
        self.assertTrue(timers.turn(now - ALONE_AFTER - 5))
        # After sleep an old timer may have been replaced while nobody could tell this computer.
        timers.turned = now - 3600
        timers.reconcile()
        self.assertFalse(timers.turn(now - 3000))

    async def test_a_constant_time_is_shared_and_a_choice_for_this_run_stands(self):
        await self.share()
        self.save(self.other, auto_off=60)
        await self.share()
        self.assertEqual(self.home.device(DEVICE)["auto_off"], 60)
        await self.seen(self.home, self.other, Pow=0)
        # Turned on with a time of its own on one computer, and seen on both.
        await self.other.set_timer(DEVICE, 20)
        await self.seen(self.home)
        await timer_turn(self.home)
        self.assertIsNone(self.off_at(self.home), "the home computer first lets a choice arrive")
        await self.share()
        self.assertAlmostEqual(self.off_at(self.home) - time(), 20 * 60, delta=2)
        # A canceled run stays without a timer on every computer.
        await self.home.set_timer(DEVICE, 0)
        await self.share()
        for computer in (self.home, self.other):
            await self.seen(computer)
            await timer_turn(computer)
            self.assertIsNone(self.off_at(computer))
        # The next run gets the constant time again.
        await self.seen(self.home, self.other, Pow=0)
        await self.share()
        await self.seen(self.home, self.other, Pow=1)
        self.save(self.home, turned_on=time() - 6)
        self.cloud.carry(self.home)
        await timer_turn(self.home)
        await self.share()
        self.assertAlmostEqual(self.off_at(self.other) - time(), 60 * 60, delta=8)

    async def test_a_reading_from_before_the_timer_does_not_remove_it(self):
        await self.share()
        await self.seen(self.home, self.other, Pow=0)
        reading = self.unit.read

        async def slow():
            fields = await reading()
            self.unit.read = reading
            await self.home.set_timer(DEVICE, 30)
            await self.share()
            return {**fields, "Pow": 0}

        self.unit.read = slow
        self.save(self.other, last_seen=0)
        await self.seen(self.other)
        self.assertIsNotNone(self.off_at(self.other))

    async def test_the_lengths_are_shared_and_a_unit_not_known_here_is_left_alone(self):
        with self.other.store.transaction():
            self.other.store.put("settings", "timers", {"minutes": [15]})
        stranger = "auto-off:" + "f" * 12
        self.cloud.rows[stranger] = {"value": {"minutes": 5}, "revision": 1}
        await self.share()
        self.assertEqual(self.home.store.get("settings", "timers"), {"minutes": [15]})
        self.assertEqual(self.cloud.rows[stranger]["revision"], 1)


if __name__ == "__main__":
    unittest.main()

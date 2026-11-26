import asyncio
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from time import time
from unittest.mock import AsyncMock, patch

from local_home.backup import backup_database
from local_home.scheduler import ZONE
from local_home.supervision import Worker

from backend.controller import Controller
from backend.scheduler import Scheduler
from backend.store import Store
from test_climate import DEVICE, rule, saved


class Reliability(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(temporary) / "data.sqlite3"
        self.store = Store(self.path)
        self.addCleanup(self.store.db.close)
        self.controller = Controller(self.store)
        self.controller.command = AsyncMock(return_value="verified")
        self.engine = Scheduler(self.store, self.controller)

    def add(self, identity, item, cursor):
        with self.store.transaction():
            self.store.put("schedules", identity, saved(item, cursor))

    def once(self, identity, at, action):
        self.add(identity, rule(kind="once", at=datetime.fromtimestamp(at, UTC), action=action), at - 5)

    async def tick(self, now):
        with patch("local_home.scheduler.time", return_value=now):
            self.engine.tick(now)
            await asyncio.gather(*self.engine.active)
        return {receipt["name"]: receipt["status"] for receipt in self.store.receipts()}

    async def test_wake_after_missed_start_still_dispatches_off(self):
        now = datetime(2026, 11, 29, 18, 0, 2, tzinfo=ZONE).timestamp()
        start = datetime(2026, 11, 29, 7, tzinfo=ZONE).timestamp()
        self.add("work", rule(kind="range", end="18:00"), start)
        await self.tick(now)
        self.controller.command.assert_awaited_once()
        self.assertEqual(self.controller.command.await_args.args, (DEVICE, {"power": 0}))
        self.assertEqual([r["status"] for r in self.store.receipts()], ["verified", "missed"])

    async def test_cancellation_while_waiting_for_device_resubmits_only_survivor(self):
        now = time()
        self.once("power", now - 1, {"power": 1})
        self.once("temperature", now - 1, {"temperature": 23})
        dispatched = []

        async def command(device, action, guard, report):
            if "temperature" in action:
                await asyncio.sleep(0)
                with self.store.transaction():
                    self.store.remove("schedules", "temperature")
            if not guard():
                return "canceled"
            dispatched.append(action)
            return "verified"

        self.controller.command.side_effect = command
        await self.tick(now)
        self.assertEqual(dispatched, [{"power": 1}])
        self.assertEqual({r["schedule"]: r["status"] for r in self.store.receipts()},
                         {"power": "verified", "temperature": "canceled"})

    async def test_partial_readback_verifies_only_matching_receipt(self):
        now = time()
        self.once("power", now - 1, {"power": 1})
        self.once("temperature", now - 1, {"temperature": 23})

        async def command(device, action, guard, report):
            report(lambda fields: fields == {"power": 1})
            return "unverified"

        self.controller.command.side_effect = command
        await self.tick(now)
        self.assertEqual({r["schedule"]: r["status"] for r in self.store.receipts()},
                         {"power": "verified", "temperature": "unverified"})

    async def test_manual_change_between_claim_and_dispatch(self):
        now = time()
        self.once("off", now - 20, {"power": 0})
        self.engine.tick(now)
        self.controller.override(DEVICE)
        await asyncio.gather(*self.engine.active)
        self.controller.command.assert_not_awaited()
        self.assertEqual(self.store.receipts()[0]["status"], "superseded")

    async def test_detecting_remote_change_during_preflight_blocks_retry(self):
        with self.store.transaction():
            self.store.put("devices", DEVICE, {"name": "משרד", "ip": "192.168.1.5", "version": 2,
                                              "last_state": {"power": 0}})
        fake = AsyncMock()
        fake.version = 2
        fake.read.return_value = {"Pow": 1, "Mod": 1, "SetTem": 23}
        self.controller.sessions[DEVICE] = fake
        self.controller.command = Controller.command.__get__(self.controller)
        now = time()
        self.once("off", now - 1, {"power": 0})
        await self.tick(now)
        fake.write.assert_not_awaited()
        self.assertEqual(self.store.receipts()[0]["status"], "superseded")

    async def test_later_missed_start_supersedes_delayed_shutdown(self):
        now = time()
        self.once("off", now - 30, {"power": 0})
        self.once("on", now - 16, {"power": 1})
        await self.tick(now)
        self.controller.command.assert_not_awaited()
        self.assertEqual({r["schedule"]: r["status"] for r in self.store.receipts()},
                         {"off": "superseded", "on": "missed"})

    async def test_crash_after_claim_recovers_as_unknown_without_replaying(self):
        now = time()
        self.once("off", now - 1, {"power": 0})
        self.engine.tick(now)
        pending = tuple(self.engine.active)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        self.assertEqual(self.store.receipts()[0]["status"], "sending")
        self.store.recover()
        await self.tick(now)
        self.controller.command.assert_not_awaited()
        self.assertEqual(self.store.receipts()[0]["status"], "unknown")

    async def test_long_outage_bounds_history_and_emits_update(self):
        now = datetime(2026, 11, 29, 12, tzinfo=ZONE).timestamp()
        self.add("daily", rule(kind="range", end="18:00", days=list(range(7))), now - 365 * 86400)
        changed = asyncio.Event()
        self.controller.events.add(changed)
        await self.tick(now)
        self.assertTrue(changed.is_set())
        self.assertEqual(len(self.store.receipts()), 3)
        self.assertTrue(all(r["status"] == "missed" for r in self.store.receipts()))

    async def test_backup_includes_committed_wal_and_leaves_original(self):
        self.once("kept", time() + 50, {"power": 1})
        backup = self.path.with_name("backup.sqlite3")
        backup_database(self.path, backup)
        snapshot = Store(backup)
        try:
            self.assertEqual(self.store.all("schedules"), snapshot.all("schedules"))
        finally:
            snapshot.db.close()

    async def test_worker_recovers_without_overlapping_instances(self):
        attempts = 0
        failed = asyncio.Event()
        recovered = asyncio.Event()

        async def loop(beat):
            nonlocal attempts
            attempts += 1
            beat()
            if attempts == 1:
                raise RuntimeError("simulated failure")
            recovered.set()
            await asyncio.Future()

        def changed():
            if worker.health()["state"] == "retrying":
                failed.set()

        worker = Worker("scheduler", loop, 5, changed)
        try:
            with self.assertLogs("local_home.supervision", level="ERROR"):
                await asyncio.wait_for(failed.wait(), 2)
                self.assertEqual(worker.health()["failures"], 1)
                await asyncio.wait_for(recovered.wait(), 2)
            self.assertEqual(worker.health()["state"], "running")
            self.assertEqual(attempts, 2)
        finally:
            worker.task.cancel()
            await asyncio.gather(worker.task, return_exceptions=True)

import asyncio
import time
import unittest
from unittest.mock import patch

from local_home.supervision import Worker, stop_workers
from local_home.task_lifecycle import cancel_tasks, drain_tasks


class TaskLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_canceling_drain_twice_does_not_cancel_owned_work(self):
        release = asyncio.Event()
        child = asyncio.create_task(release.wait())
        owner = asyncio.create_task(drain_tasks((child,)))
        try:
            await asyncio.sleep(0)
            for _ in range(2):
                owner.cancel()
                await asyncio.sleep(0)
                self.assertFalse(owner.done())
                self.assertFalse(child.done())
        finally:
            release.set()
            await asyncio.gather(owner, child, return_exceptions=True)
        self.assertTrue(owner.cancelled())
        self.assertFalse(child.cancelled())

    async def test_canceling_cleanup_does_not_interrupt_child_finalizer(self):
        ready, cleaning, release = (asyncio.Event() for _ in range(3))
        completed = []

        async def child():
            try:
                ready.set()
                await asyncio.Future()
            finally:
                cleaning.set()
                await release.wait()
                completed.append(True)

        task = asyncio.create_task(child())
        await ready.wait()
        owner = asyncio.create_task(cancel_tasks((task,)))
        try:
            await asyncio.wait_for(cleaning.wait(), 1)
            owner.cancel()
            await asyncio.sleep(0)
            self.assertFalse(owner.done())
            self.assertFalse(task.done())
        finally:
            release.set()
            await asyncio.gather(task, owner, return_exceptions=True)
        self.assertEqual(completed, [True])
        self.assertTrue(owner.cancelled())


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def test_stale_heartbeat_cannot_mark_replacement_running(self):
        callbacks = []
        restarted = asyncio.Event()
        release = asyncio.Event()

        async def factory(beat):
            callbacks.append(beat)
            if len(callbacks) == 1:
                beat()
                raise RuntimeError("first attempt failed")
            restarted.set()
            await release.wait()
            beat()
            await asyncio.Future()

        worker = Worker("test", factory, 5, lambda: None)
        try:
            with self.assertLogs("local_home.supervision", "ERROR"):
                await asyncio.wait_for(restarted.wait(), 3)
            self.assertEqual(worker.health()["state"], "starting")
            deadline = worker.deadline
            callbacks[0]()
            self.assertEqual(worker.health()["state"], "starting")
            self.assertEqual(worker.deadline, deadline)
            release.set()
            await asyncio.sleep(0)
            self.assertEqual(worker.health()["state"], "running")
        finally:
            await stop_workers((worker,))

    async def test_notification_error_does_not_stop_supervision(self):
        ready = asyncio.Event()

        def changed():
            raise RuntimeError("notification failed")

        async def factory(beat):
            beat()
            ready.set()
            await asyncio.Future()

        with self.assertLogs("local_home.supervision", "ERROR"):
            worker = Worker("test", factory, 5, changed)
            try:
                await asyncio.wait_for(ready.wait(), 1)
                self.assertEqual(worker.health()["state"], "running")
            finally:
                await stop_workers((worker,))

    async def test_sync_factory_failure_is_restarted(self):
        ready = asyncio.Event()
        attempts = []

        def factory(beat):
            attempts.append(beat)
            if len(attempts) == 1:
                raise RuntimeError("factory failure")

            async def run():
                beat()
                ready.set()
                await asyncio.Future()

            return run()

        worker = Worker("test", factory, 5, lambda: None)
        try:
            with self.assertLogs("local_home.supervision", "ERROR") as logged:
                await asyncio.wait_for(ready.wait(), 3)
            self.assertEqual([record.activity for record in logged.records], ["worker:test"])
            self.assertEqual(worker.health()["state"], "running")
            self.assertEqual(worker.failures, 1)
        finally:
            await stop_workers((worker,))

    async def test_a_worker_survives_a_suspended_process_and_is_still_watched_after_it(self):
        attempts, answered, resumed = [], asyncio.Event(), asyncio.Event()

        async def factory(beat):
            attempts.append(beat)
            beat()
            await answered.wait()  # A device that answers only after the computer is awake again.
            beat()
            resumed.set()
            await asyncio.Future()

        with patch("local_home.supervision.SUSPENDED", 0.1):
            worker = Worker("test", factory, 0.2, lambda: None)
            try:
                await asyncio.sleep(0.05)
                # Nothing in the process runs, as while the computer sleeps.
                time.sleep(0.6)  # noqa: ASYNC251
                await asyncio.sleep(0.05)
                self.assertEqual((len(attempts), worker.failures), (1, 0))
                answered.set()
                await asyncio.wait_for(resumed.wait(), 1)
                self.assertEqual(worker.health()["state"], "running")
                with self.assertLogs("local_home.supervision", "ERROR"):
                    await asyncio.sleep(0.4)
                self.assertEqual(worker.failures, 1)
            finally:
                await stop_workers((worker,))

    async def test_shutdown_during_timeout_cleanup_does_not_restart_or_double_cancel(self):
        cleaning, release = asyncio.Event(), asyncio.Event()
        attempts, completed = [], []

        async def factory(beat):
            attempts.append(beat)
            try:
                await asyncio.Future()
            finally:
                cleaning.set()
                await release.wait()
                completed.append(True)

        worker = Worker("test", factory, 0.03, lambda: None)
        shutdown = None
        try:
            with self.assertLogs("local_home.supervision", "ERROR"):
                await asyncio.wait_for(cleaning.wait(), 1)
            shutdown = asyncio.create_task(stop_workers((worker,)))
            await asyncio.sleep(0)
            self.assertFalse(shutdown.done())
            self.assertFalse(worker.task.done())
        finally:
            release.set()
            if shutdown is not None:
                await asyncio.wait_for(shutdown, 2)
            else:
                await stop_workers((worker,))
        self.assertEqual(len(attempts), 1)
        self.assertEqual(completed, [True])

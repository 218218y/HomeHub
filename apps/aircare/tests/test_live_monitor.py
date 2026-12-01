"""Deterministic service-level regressions; no real purifier or DPAPI required."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from time import time
from unittest.mock import Mock, patch

from devices import Devices
from test_aircare import SECRET, Transport


class MemoryVault:
    def __init__(self):
        self.tokens = {}

    def put(self, reference, token):
        self.tokens[reference] = token

    def get(self, reference):
        return self.tokens.get(reference)

    def revoke(self, reference):
        self.tokens.pop(reference, None)


class LiveMonitorTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.transport = Transport()
        self.ctl = Devices(Path(self.folder.name) / 'db.sqlite3', MemoryVault(), connection=self.transport.connect)
        self.first = (await self.ctl.add('192.168.1.20', SECRET, 'A', ''))['id']
        self.second = (await self.ctl.add('192.168.1.21', SECRET, 'B', ''))['id']

    async def asyncTearDown(self):
        await self.ctl.drain_refreshes()
        self.ctl.db.close()
        self.folder.cleanup()

    async def wait_for(self, predicate):
        async with asyncio.timeout(4):
            while not predicate():
                await asyncio.sleep(.02)

    async def test_visible_device_refreshes_without_post_and_others_keep_background_cadence(self):
        self.transport.states['192.168.1.20']['pm25'] = 31
        self.transport.states['192.168.1.21']['pm25'] = 47
        self.ctl.overview(self.first)
        with patch('devices.ACTIVE_INTERVAL', .01), patch('devices.BACKGROUND_INTERVAL', 60):
            task = asyncio.create_task(self.ctl.monitor(lambda: None))
            try:
                await self.wait_for(lambda: self.ctl.readings[self.first]['values']['pm25'] == 31)
                self.assertEqual(self.ctl.readings[self.second]['values']['pm25'], 22)
                self.ctl.overview(self.second)
                await self.wait_for(lambda: self.ctl.readings[self.second]['values']['pm25'] == 47)
                self.transport.states.pop('192.168.1.20')
                await self.wait_for(lambda: self.ctl.readings[self.first]['availability'] == 'offline')
                self.assertEqual(self.ctl.readings[self.first]['values']['pm25'], 31)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_stale_snapshot_cannot_publish_controls(self):
        self.ctl.readings[self.first]['checkedAt'] = int(time()) - 100
        view = self.ctl.view(self.ctl.entry(self.first))
        self.assertEqual(view['availability'], 'stale')
        self.assertEqual(view['controls'], [])
        self.assertEqual(view['values']['pm25'], 8)

    async def test_command_waits_for_read_and_does_not_dispatch_twice(self):
        async with self.ctl.lock(self.first):
            command = asyncio.create_task(self.ctl.command(self.first, 'mode', 1))
            await asyncio.sleep(0)
            self.assertEqual((await self.ctl.command(self.first, 'mode', 1))['code'], 'busy')
            self.assertEqual(self.transport.writes, [])
        self.assertEqual((await command)['state'], 'verified')
        self.assertEqual(self.transport.writes, [(self.first, 'mode', 1)])
        self.assertEqual(self.ctl.readings[self.first]['values']['mode'], 1)

    async def test_simultaneous_refreshes_share_result(self):
        original = self.ctl.connection
        self.ctl.connection = Mock(side_effect=original)
        a, b = await asyncio.gather(self.ctl.refresh(self.first), self.ctl.refresh(self.first))
        self.assertEqual(a, b)
        self.assertEqual(self.ctl.connection.call_count, 1)

    async def test_immediate_refreshes_share_even_without_io_suspension(self):
        # A completed executor future need not yield control to another coroutine.
        async def immediate(func, *args):
            return func(*args)

        self.ctl.connection = Mock(side_effect=self.ctl.connection)
        with patch('devices.asyncio.to_thread', immediate):
            results = await asyncio.gather(*(self.ctl.refresh(self.first) for _ in range(8)))
            self.assertTrue(all(result == results[0] for result in results))
            self.assertEqual(self.ctl.connection.call_count, 1)
            self.transport.states['192.168.1.20']['pm25'] = 99
            self.assertEqual((await self.ctl.refresh(self.first))['values']['pm25'], 99)
            self.assertEqual(self.ctl.connection.call_count, 2)

    async def test_cancelled_request_does_not_release_transport_or_cancel_other_waiters(self):
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()
        original = self.ctl.connection

        def blocked(ip, token, expected):
            if expected == self.first:
                loop.call_soon_threadsafe(started.set)
                if not release.wait(5):
                    raise TimeoutError("test did not release transport")
            return original(ip, token, expected)

        self.ctl.connection = Mock(side_effect=blocked)
        first = asyncio.create_task(self.ctl.refresh(self.first))
        second = command = None
        try:
            await asyncio.wait_for(started.wait(), 2)
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertTrue(self.ctl.lock(self.first).locked())
            second = asyncio.create_task(self.ctl.refresh(self.first))
            command = asyncio.create_task(self.ctl.command(self.first, 'mode', 1))
            # An unrelated device can complete while the first is blocked.
            other = await asyncio.wait_for(self.ctl.refresh(self.second), 2)
            self.assertEqual(other['values']['pm25'], 22)
            self.assertFalse(second.done())
            self.assertFalse(command.done())
            self.assertEqual(self.ctl.connection.call_count, 2)
            self.assertEqual(self.transport.writes, [])
        finally:
            release.set()
            await asyncio.gather(first, return_exceptions=True)
            if second is not None:
                await asyncio.gather(second, return_exceptions=True)
            if command is not None:
                await asyncio.gather(command, return_exceptions=True)
        self.assertEqual(second.result()['availability'], 'online')
        self.assertEqual(command.result()['state'], 'verified')
        self.assertEqual(self.ctl.connection.call_count, 3)
        self.assertEqual(self.transport.writes, [(self.first, 'mode', 1)])

    async def test_shutdown_drains_detached_refresh_before_database_close(self):
        started = asyncio.Event()
        release = asyncio.Event()
        to_thread = asyncio.to_thread

        async def blocked(func, *args):
            started.set()
            await release.wait()
            return await to_thread(func, *args)

        self.transport.states['192.168.1.20']['pm25'] = 37
        with patch('devices.asyncio.to_thread', blocked):
            request = asyncio.create_task(self.ctl.refresh(self.first))
            drain = None
            try:
                await asyncio.wait_for(started.wait(), 2)
                request.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await request
                drain = asyncio.create_task(self.ctl.drain_refreshes())
                await asyncio.sleep(0)
                self.assertFalse(drain.done())
                self.assertTrue(self.ctl.lock(self.first).locked())
            finally:
                release.set()
                await asyncio.gather(request, return_exceptions=True)
                if drain is not None:
                    await drain
            self.assertEqual(self.ctl.readings[self.first]['values']['pm25'], 37)
            self.assertFalse(self.ctl.lock(self.first).locked())
            self.assertEqual(self.ctl.refresh_tasks, {})

    async def test_shared_offline_result_does_not_prevent_fresh_retry(self):
        state = self.transport.states.pop('192.168.1.20')
        self.ctl.connection = Mock(side_effect=self.ctl.connection)
        a, b = await asyncio.gather(self.ctl.refresh(self.first), self.ctl.refresh(self.first))
        self.assertEqual(a, b)
        self.assertEqual(a['availability'], 'offline')
        self.assertEqual(a['controls'], [])
        self.assertEqual(self.ctl.connection.call_count, 1)
        self.transport.states['192.168.1.20'] = state
        result = await self.ctl.refresh(self.first)
        self.assertEqual(result['availability'], 'online')
        self.assertEqual(self.ctl.connection.call_count, 2)

    async def test_pending_verification_is_shared_and_promotes_only_once(self):
        await self.ctl.remove(self.second)
        await self.ctl.queue_import(SimpleNamespace(identity=self.second, ip='192.168.1.21',
            model='zhimi.airp.mb5a', name='B', room='', token=SECRET))
        self.ctl.connection = Mock(side_effect=self.ctl.connection)
        a, b = await asyncio.gather(self.ctl.refresh(self.second), self.ctl.refresh(self.second))
        self.assertEqual(a, b)
        self.assertEqual(a['availability'], 'online')
        self.assertEqual(self.ctl.connection.call_count, 1)
        self.assertIsNone(self.ctl.pending(self.second))
        self.assertIsNotNone(self.ctl.active(self.second))
        self.assertEqual(len(self.ctl.vault.tokens), 2)

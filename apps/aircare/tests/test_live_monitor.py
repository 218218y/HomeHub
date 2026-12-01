"""Deterministic service-level regressions; no real purifier or DPAPI required."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from time import time
from unittest.mock import patch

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
        from unittest.mock import Mock
        original = self.ctl.connection
        self.ctl.connection = Mock(side_effect=original)
        a, b = await asyncio.gather(self.ctl.refresh(self.first), self.ctl.refresh(self.first))
        self.assertEqual(a, b)
        self.assertEqual(self.ctl.connection.call_count, 1)

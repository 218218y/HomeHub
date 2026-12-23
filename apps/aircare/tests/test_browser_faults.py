import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from browser_faults import BrowserFaults


class BrowserFaultTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.calls = []

        async def app(scope, receive, send):
            self.calls.append(scope['path'])
            await BrowserFaults._reply(send, 200, {'fixture': 'real'})

        self.middleware = BrowserFaults(app, self.root, timeout=2, interval=.001)

    async def request(self, path='/api/devices', method='GET', query=b'viewing=386af412'):
        messages = []

        async def send(message):
            messages.append(message)

        await self.middleware({'type': 'http', 'path': path, 'method': method,
                               'query_string': query}, None, send)
        return messages[0]['status'], json.loads(messages[1]['body'])

    async def wait_entered(self, name):
        async def wait():
            while not (self.root / name).exists():  # noqa: ASYNC110 - the marker is a file
                await asyncio.sleep(.001)
        await asyncio.wait_for(wait(), 1)

    async def test_cancelled_read_can_be_replaced_and_released(self):
        gate = self.root / 'hold-overview-386af412'
        gate.touch()
        first = asyncio.create_task(self.request())
        await self.wait_entered('entered-overview-386af412')
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first
        (self.root / 'entered-overview-386af412').unlink()
        second = asyncio.create_task(self.request())
        await self.wait_entered('entered-overview-386af412')
        self.assertFalse(second.done())
        self.assertFalse(self.calls)
        gate.unlink()
        self.assertEqual(await second, (200, {'fixture': 'real'}))
        self.assertEqual(self.calls, ['/api/devices'])

    async def test_failed_read_is_scoped_to_one_device(self):
        (self.root / 'fail-overview-386af412').touch()
        self.assertEqual((await self.request())[0], 503)
        self.assertEqual((await self.request(query=b'viewing=786af400'))[0], 200)
        self.assertEqual((await self.request(query=b'viewing=../../secret'))[0], 200)
        self.assertEqual(len(self.calls), 2)

    async def test_held_command_never_reaches_real_dispatch(self):
        gate = self.root / 'hold-command'
        gate.touch()
        command = asyncio.create_task(self.request('/api/devices/386af412/command', 'POST'))
        await self.wait_entered('entered-command')
        self.assertFalse(command.done())
        gate.unlink()
        status, body = await command
        self.assertEqual(status, 200)
        self.assertEqual(body['outcome']['state'], 'uncertain')
        self.assertFalse(self.calls)

    async def test_gate_timeout_does_not_dispatch(self):
        (self.root / 'hold-command').touch()
        self.middleware.timeout = .05
        status, _ = await self.request('/api/devices/386af412/command', 'POST')
        self.assertEqual(status, 504)
        self.assertFalse(self.calls)

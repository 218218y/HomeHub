import asyncio
import json
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from local_home.scheduler import Scheduler
from local_home.storage import SQLiteStore


class Store(SQLiteStore):
    def __init__(self, path):
        super().__init__(path, ('CREATE TABLE records (kind TEXT, id TEXT, body TEXT, PRIMARY KEY(kind,id))',))

    def all(self, kind):
        return {key: json.loads(value) for key, value in self.db.execute(
            'SELECT id,body FROM records WHERE kind=?', (kind,))}

    def get(self, kind, key):
        return self.all(kind).get(key)

    def put(self, kind, key, value):
        self.db.execute('INSERT OR REPLACE INTO records VALUES (?,?,?)', (kind, key, json.dumps(value)))

    def record(self, key, value):
        self.put('history', key, value)


class SchedulerDispatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(Path(tmp, 'test.db'))
        self.addCleanup(self.store.db.close)
        self.controller = SimpleNamespace(generations={}, last_override={}, changed=lambda: None,
                                          command=AsyncMock(return_value='verified'))
        self.wall = 2000000000.0
        self.mono = 100.0
        self.enterContext(patch('local_home.scheduler.time', lambda: self.wall))
        self.engine = Scheduler(self.store, self.controller, lambda a, b: a != b,
                                is_shutdown=lambda a: a == {'power': 0})

    def add(self, key='a', action=None, *, age=1):
        stamp = self.wall - age
        with self.store.transaction():
            self.store.put('schedules', key, {'kind': 'once', 'at': datetime.fromtimestamp(stamp, UTC).isoformat(),
                'action': action or {'power': 0}, 'enabled': True, 'paused_until': None, 'devices': ['device'],
                'cursor': stamp-1, 'name': key, 'revision': '1', 'skip': None})
        return stamp

    async def drain(self):
        await asyncio.gather(*self.engine.active)

    def statuses(self):
        return {r['schedule']: r['status'] for r in self.store.all('history').values()}

    async def test_clock_regression_before_occurrence_cannot_dispatch(self):
        stamp = self.add()
        self.engine.tick(self.wall)
        self.wall = stamp - 1
        await self.drain()
        self.controller.command.assert_not_awaited()
        self.assertEqual(self.statuses(), {'a': 'canceled'})

    async def test_profile_change_while_waiting_invalidates_claim(self):
        fields = {'power': 0}
        self.engine.resolve_action = lambda _: dict(fields)
        self.add(action={'profile': 'id'})
        async def command(device, action, guard, report):
            fields['power'] = 1
            self.assertFalse(guard())
            return 'canceled'
        self.controller.command.side_effect = command
        self.engine.tick(self.wall)
        await self.drain()
        self.controller.command.assert_awaited_once()
        self.assertEqual(self.statuses(), {'a': 'canceled'})

    async def test_rollback_does_not_publish_uncommitted_supersession(self):
        stamp = self.add()
        original = self.store.record
        def fail(*args):
            original(*args)
            raise RuntimeError('disk error')
        with patch.object(self.store, 'record', fail), self.assertRaises(RuntimeError):
            self.engine.tick(self.wall)
        self.assertEqual(self.engine.latest, {})
        self.assertEqual(self.statuses(), {})
        self.assertLess(self.store.get('schedules','a')['cursor'], stamp)
        self.engine.tick(self.wall)
        await self.drain()
        self.assertEqual(self.statuses(), {'a': 'verified'})

    async def test_monotonic_deadline_is_not_extended_by_wall_clock_correction(self):
        self.add(age=10)
        with patch('local_home.scheduler.monotonic', lambda: self.mono):
            self.engine.tick(self.wall)
            self.mono += 46
            # Wall time is still inside the dispatch window, but the actual
            # waiting budget has elapsed.
            await self.drain()
        self.controller.command.assert_not_awaited()
        self.assertEqual(self.statuses(), {'a': 'canceled'})

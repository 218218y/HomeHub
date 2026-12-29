"""Deterministic service-level regressions; no real purifier or DPAPI required."""

import asyncio
import tempfile
import unittest
from pathlib import Path
from threading import Event
from time import time
from types import SimpleNamespace
from unittest.mock import Mock, patch

from devices import ACTIVE_INTERVAL, BACKGROUND_INTERVAL, READ_ATTEMPTS, STALE_AFTER, Devices
from miot import ConnectionFailure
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
        self.ctl = Devices(
            Path(self.folder.name) / "db.sqlite3",
            MemoryVault(),
            connection=self.transport.connect,
            locator=self.transport.locate,
        )
        self.first = (await self.ctl.add("192.168.1.20", SECRET, "A", ""))["id"]
        self.second = (await self.ctl.add("192.168.1.21", SECRET, "B", ""))["id"]

    async def asyncTearDown(self):
        await self.ctl.drain_refreshes()
        self.ctl.registry.db.close()
        self.folder.cleanup()

    async def wait_for(self, predicate):
        async with asyncio.timeout(4):
            while not predicate():  # noqa: ASYNC110 - any state may be awaited
                await asyncio.sleep(0.02)

    async def test_visible_device_refreshes_without_post_and_others_keep_background_cadence(self):
        self.transport.states["192.168.1.20"]["pm25"] = 31
        self.transport.states["192.168.1.21"]["pm25"] = 47
        self.ctl.overview(self.first)
        with patch("devices.ACTIVE_INTERVAL", 0.01), patch("devices.BACKGROUND_INTERVAL", 60):
            task = asyncio.create_task(self.ctl.monitor(lambda: None))
            try:
                await self.wait_for(lambda: self.ctl.readings[self.first]["values"]["pm25"] == 31)
                self.assertEqual(self.ctl.readings[self.second]["values"]["pm25"], 22)
                self.ctl.overview(self.second)
                await self.wait_for(lambda: self.ctl.readings[self.second]["values"]["pm25"] == 47)
                self.transport.states.pop("192.168.1.20")
                await self.wait_for(lambda: self.ctl.readings[self.first]["availability"] == "offline")
                self.assertEqual(self.ctl.readings[self.first]["values"]["pm25"], 31)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_stale_snapshot_cannot_publish_controls(self):
        self.ctl.readings[self.first]["checkedAt"] = int(time()) - 100
        view = self.ctl.view(self.ctl.registry.entry(self.first))
        self.assertEqual(view["availability"], "stale")
        self.assertEqual(view["controls"], [])
        self.assertEqual(view["values"]["pm25"], 8)

    async def test_a_page_that_opens_on_a_background_reading_sees_it_as_current(self):
        self.assertGreater(STALE_AFTER, BACKGROUND_INTERVAL + ACTIVE_INTERVAL)
        self.ctl.readings[self.first]["checkedAt"] = int(time()) - BACKGROUND_INTERVAL - 5
        view = next(item for item in self.ctl.overview(self.first) if item["id"] == self.first)
        self.assertEqual(view["availability"], "online")
        self.assertIn("power", view["controls"])

    def losing(self, lost):
        """A connection on which the numbered reads, counted over all sessions, get no answer."""
        original = self.ctl.connection
        reads = []

        def connect(*args):
            peer = original(*args)
            read = peer.read

            def counted(fields):
                reads.append(list(fields))
                if len(reads) in lost:
                    raise ConnectionFailure()
                return read(fields)

            peer.read = counted
            return peer

        self.ctl.connection = connect
        return reads

    async def test_a_lost_answer_removes_nothing_that_was_known(self):
        whole = self.ctl.view(self.ctl.registry.entry(self.first))
        reads = self.losing({2, 4})
        view = await self.ctl.refresh(self.first)
        self.assertEqual(view["availability"], "online")
        self.assertEqual(view["values"], whole["values"])
        self.assertEqual(view["controls"], whole["controls"])
        # What was answered is not read again.
        self.assertEqual(sum("mode" in fields for fields in reads), 1)

    async def test_a_known_purifier_that_misses_a_session_stays_online(self):
        original = self.ctl.connection
        self.ctl.connection = Mock(side_effect=[ConnectionFailure(), original("192.168.1.20", SECRET, self.first)])
        with patch.object(self.ctl, "locator") as search:
            self.assertEqual((await self.ctl.refresh(self.first))["availability"], "online")
        search.assert_not_called()

    async def test_command_waits_for_read_and_does_not_dispatch_twice(self):
        async with self.ctl.lock(self.first):
            command = asyncio.create_task(self.ctl.command(self.first, "mode", 1))
            await asyncio.sleep(0)
            self.assertEqual((await self.ctl.command(self.first, "mode", 1))["code"], "busy")
            self.assertEqual(self.transport.writes, [])
        self.assertEqual((await command)["state"], "verified")
        self.assertEqual(self.transport.writes, [(self.first, "mode", 1)])
        self.assertEqual(self.ctl.readings[self.first]["values"]["mode"], 1)

    async def test_cancel_before_dispatch_never_writes(self):
        async with self.ctl.lock(self.first):
            request = asyncio.create_task(self.ctl.command(self.first, "mode", 1))
            await asyncio.sleep(0)
            owner = self.ctl.commanding[self.first]
            request.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await request
        # The request cancellation itself (not service shutdown) fences the write.
        self.assertEqual((await asyncio.wait_for(owner, 2))["code"], "canceled")
        self.assertFalse(self.ctl.stopping)
        self.assertEqual(self.transport.writes, [])

    async def test_cancel_during_write_keeps_transport_owned_until_readback(self):
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()
        closed = Event()
        original = self.ctl.connection

        def connect(ip, token, expected):
            peer = original(ip, token, expected)
            write, close = peer.write, peer.__exit__

            def blocked(field, value):
                loop.call_soon_threadsafe(started.set)
                if not release.wait(5):
                    raise TimeoutError("test did not release write")
                if closed.is_set():
                    raise AssertionError("socket closed while the write was still running")
                return write(field, value)

            peer.write = blocked

            # __exit__ is called explicitly by the command owner.
            def exit_peer(*args):
                closed.set()
                return close(*args)

            peer.__exit__ = exit_peer
            return peer

        self.ctl.connection = connect
        request = asyncio.create_task(self.ctl.command(self.first, "mode", 1))
        drain = None
        try:
            await asyncio.wait_for(started.wait(), 2)
            request.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await request
            self.assertTrue(self.ctl.lock(self.first).locked())
            self.assertFalse(closed.is_set())
            self.assertEqual((await self.ctl.command(self.first, "mode", 2))["code"], "busy")
            drain = asyncio.create_task(self.ctl.drain_operations())
            await asyncio.sleep(0)
            self.assertFalse(drain.done())
        finally:
            release.set()
            await asyncio.gather(request, return_exceptions=True)
            if drain is not None:
                await asyncio.wait_for(drain, 3)
            else:
                await asyncio.sleep(0.1)
        self.assertTrue(closed.is_set())
        self.assertFalse(self.ctl.lock(self.first).locked())
        self.assertEqual(self.transport.writes, [(self.first, "mode", 1)])
        self.assertEqual(self.ctl.readings[self.first]["values"]["mode"], 1)

    async def test_canceled_registration_keeps_lock_until_inspection_finishes(self):
        loop = asyncio.get_running_loop()
        started, release = asyncio.Event(), Event()
        original = self.ctl.connection

        def blocked(ip, token, expected):
            loop.call_soon_threadsafe(started.set)
            if not release.wait(5):
                raise TimeoutError("test did not release inspection")
            return original(ip, token, expected)

        self.ctl.connection = blocked
        request = asyncio.create_task(self.ctl.add("192.168.1.20", SECRET, "Renamed", "", self.first))
        try:
            await asyncio.wait_for(started.wait(), 2)
            request.cancel()
            await asyncio.sleep(0)
            self.assertTrue(self.ctl.registration.locked())
            self.assertFalse(request.done())
        finally:
            release.set()
            await asyncio.gather(request, return_exceptions=True)
        self.assertTrue(request.cancelled())
        self.assertFalse(self.ctl.registration.locked())
        self.assertEqual(self.ctl.registry.entry(self.first)["name"], "A")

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
        with patch("devices.asyncio.to_thread", immediate):
            results = await asyncio.gather(*(self.ctl.refresh(self.first) for _ in range(8)))
            self.assertTrue(all(result == results[0] for result in results))
            self.assertEqual(self.ctl.connection.call_count, 1)
            self.transport.states["192.168.1.20"]["pm25"] = 99
            self.assertEqual((await self.ctl.refresh(self.first))["values"]["pm25"], 99)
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
            command = asyncio.create_task(self.ctl.command(self.first, "mode", 1))
            # An unrelated device can complete while the first is blocked.
            other = await asyncio.wait_for(self.ctl.refresh(self.second), 2)
            self.assertEqual(other["values"]["pm25"], 22)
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
        self.assertEqual(second.result()["availability"], "online")
        self.assertEqual(command.result()["state"], "verified")
        self.assertEqual(self.ctl.connection.call_count, 3)
        self.assertEqual(self.transport.writes, [(self.first, "mode", 1)])

    async def test_shutdown_drains_detached_refresh_before_database_close(self):
        started = asyncio.Event()
        release = asyncio.Event()
        to_thread = asyncio.to_thread

        async def blocked(func, *args):
            started.set()
            await release.wait()
            return await to_thread(func, *args)

        self.transport.states["192.168.1.20"]["pm25"] = 37
        with patch("devices.asyncio.to_thread", blocked):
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
            self.assertEqual(self.ctl.readings[self.first]["values"]["pm25"], 37)
            self.assertFalse(self.ctl.lock(self.first).locked())
            self.assertEqual(self.ctl.refresh_tasks, {})

    async def test_shared_offline_result_does_not_prevent_fresh_retry(self):
        state = self.transport.states.pop("192.168.1.20")
        self.ctl.connection = Mock(side_effect=self.ctl.connection)
        a, b = await asyncio.gather(self.ctl.refresh(self.first), self.ctl.refresh(self.first))
        self.assertEqual(a, b)
        self.assertEqual(a["availability"], "offline")
        self.assertEqual(a["controls"], [])
        self.assertEqual(self.ctl.connection.call_count, READ_ATTEMPTS)
        # A purifier that is already known to be away is asked once each time.
        self.ctl.connection.reset_mock()
        await self.ctl.refresh(self.first)
        self.assertEqual(self.ctl.connection.call_count, 1)
        self.ctl.connection.reset_mock()
        self.transport.states["192.168.1.20"] = state
        result = await self.ctl.refresh(self.first)
        self.assertEqual(result["availability"], "online")
        self.assertEqual(self.ctl.connection.call_count, 1)

    async def test_pending_verification_is_shared_and_promotes_only_once(self):
        await self.ctl.remove(self.second)
        await self.ctl.queue_import(
            SimpleNamespace(
                identity=self.second, ip="192.168.1.21", model="zhimi.airp.mb5a", name="B", room="", token=SECRET
            )
        )
        self.ctl.connection = Mock(side_effect=self.ctl.connection)
        a, b = await asyncio.gather(self.ctl.refresh(self.second), self.ctl.refresh(self.second))
        self.assertEqual(a, b)
        self.assertEqual(a["availability"], "online")
        self.assertEqual(self.ctl.connection.call_count, 1)
        self.assertIsNone(self.ctl.registry.pending(self.second))
        self.assertIsNotNone(self.ctl.registry.active(self.second))
        self.assertEqual(len(self.ctl.registry.vault.tokens), 2)

    async def test_mode_controls_match_operating_mode(self):
        state = self.transport.states["192.168.1.20"]
        intensity = {"favoriteLevel", "favoriteSpeed", "fanLevel", "manualLevel"}
        for mode, expected in [
            (0, set()),
            (1, set()),
            (2, {"favoriteLevel", "favoriteSpeed"}),
            (3, {"fanLevel", "manualLevel"}),
        ]:
            with self.subTest(mode=mode):
                state["mode"] = mode
                view = await self.ctl.refresh(self.first)
                self.assertEqual(set(view["controls"]) & intensity, expected)
                self.assertEqual(view["lastMode"], mode)

    async def test_custom_speed_does_not_prevent_restoring_preset(self):
        state = self.transport.states["192.168.1.20"]
        state["mode"] = 2
        await self.ctl.refresh(self.first)
        self.assertEqual((await self.ctl.command(self.first, "favoriteSpeed", 975))["state"], "verified")
        view = self.ctl.view(self.ctl.registry.entry(self.first))
        self.assertEqual(view["values"]["favoriteSpeed"], 975)
        self.assertNotIn("favoriteLevel", view["values"])
        self.assertIn("favoriteLevel", view["controls"])
        view = await self.ctl.refresh(self.first)
        self.assertNotIn("favoriteLevel", view["values"])
        self.assertIn("favoriteLevel", view["controls"])
        self.assertEqual((await self.ctl.command(self.first, "favoriteLevel", 0))["state"], "verified")
        self.assertEqual(self.ctl.view(self.ctl.registry.entry(self.first))["values"]["favoriteLevel"], 0)
        self.assertEqual(self.transport.writes, [(self.first, "favoriteSpeed", 975), (self.first, "favoriteLevel", 0)])

    async def test_partial_read_does_not_invent_values_or_remove_favorite_actions(self):
        state = self.transport.states["192.168.1.20"]
        state["mode"] = 2
        await self.ctl.refresh(self.first)
        del state["favoriteLevel"], state["favoriteSpeed"], state["manualLevel"]
        view = await self.ctl.refresh(self.first)
        self.assertEqual(view["values"]["mode"], 2)
        self.assertNotIn("favoriteLevel", view["values"])
        self.assertNotIn("favoriteSpeed", view["values"])
        self.assertIn("favoriteLevel", view["controls"])
        self.assertIn("favoriteSpeed", view["controls"])
        self.assertNotIn("fanLevel", view["controls"])
        self.assertEqual((await self.ctl.command(self.first, "favoriteLevel", 11))["state"], "verified")
        self.assertEqual((await self.ctl.refresh(self.first))["values"]["favoriteLevel"], 11)

    async def test_missing_mode_preserves_display_only_and_blocks_commands(self):
        state = self.transport.states["192.168.1.20"]
        state["mode"] = 2
        await self.ctl.refresh(self.first)
        del state["mode"]
        view = await self.ctl.refresh(self.first)
        self.assertNotIn("mode", view["values"])
        self.assertEqual(view["lastMode"], 2)
        self.assertNotIn("favoriteLevel", view["controls"])
        self.assertNotIn("mode", view["controls"])
        self.assertEqual((await self.ctl.command(self.first, "favoriteLevel", 5))["state"], "rejected")
        self.assertEqual(self.transport.writes, [])
        state["mode"] = 1
        view = await self.ctl.refresh(self.first)
        self.assertEqual(view["lastMode"], 1)
        self.assertNotIn("favoriteLevel", view["controls"])
        self.assertIsNone(self.ctl.view(self.ctl.registry.entry(self.second))["lastMode"])

    async def test_external_mode_change_is_checked_before_write(self):
        state = self.transport.states["192.168.1.20"]
        state["mode"] = 2
        await self.ctl.refresh(self.first)
        state["mode"] = 1
        self.assertEqual((await self.ctl.command(self.first, "favoriteSpeed", 900))["state"], "rejected")
        self.assertEqual(self.transport.writes, [])
        self.assertEqual(self.ctl.view(self.ctl.registry.entry(self.first))["values"]["mode"], 1)
        self.assertEqual((await self.ctl.command(self.first, "fanLevel", 2))["state"], "rejected")
        self.assertEqual(self.transport.writes, [])

    async def test_mode_change_publishes_related_controls_immediately(self):
        self.assertEqual((await self.ctl.command(self.first, "mode", 2))["state"], "verified")
        view = self.ctl.view(self.ctl.registry.entry(self.first))
        self.assertEqual(view["values"]["mode"], 2)
        self.assertIn("favoriteLevel", view["controls"])
        self.assertEqual((await self.ctl.command(self.first, "mode", 3))["state"], "verified")
        view = self.ctl.view(self.ctl.registry.entry(self.first))
        self.assertEqual(view["values"]["mode"], 3)
        self.assertIn("fanLevel", view["controls"])
        self.assertNotIn("favoriteLevel", view["controls"])

    async def test_later_batch_failure_keeps_mode_and_does_not_fake_other_values(self):
        state = self.transport.states["192.168.1.20"]
        state["mode"] = 2
        original = self.ctl.connection

        def partially_available(*args):
            peer = original(*args)
            read = peer.read

            def read_batch(fields):
                if "mode" not in fields:
                    raise ConnectionFailure()
                return read(fields)

            peer.read = read_batch
            return peer

        self.ctl.connection = partially_available
        view = await self.ctl.refresh(self.first)
        self.assertEqual(view["values"]["mode"], 2)
        self.assertEqual(view["values"]["favoriteLevel"], 4)
        self.assertIn("favoriteLevel", view["controls"])
        self.assertNotIn("pm25", view["values"])
        self.assertNotIn("sound", view["controls"])

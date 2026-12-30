"""A purifier that received a new address is followed only after its token answers there."""

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from devices import SEARCH_INTERVAL, Devices
from miot import HEADER, HELLO, locate
from test_aircare import SECRET, Transport
from test_live_monitor import MemoryVault

FIRST, SECOND = "192.168.1.20", "192.168.1.21"


async def monitor_once(controller):
    """Run one monitor cycle and wait for the reads it started."""
    started = asyncio.Event()
    task = asyncio.create_task(controller.monitor(started.set))
    await started.wait()
    for _ in range(20):
        await asyncio.sleep(0.02)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    await controller.drain_refreshes()


class RelocationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.transport = Transport()
        self.ctl = Devices(
            Path(self.folder.name) / "db.sqlite3",
            MemoryVault(),
            connection=self.transport.connect,
            locator=self.transport.locate,
        )
        self.first = (await self.ctl.add(FIRST, SECRET, "A", "salon"))["id"]

    async def asyncTearDown(self):
        await self.ctl.drain_refreshes()
        self.ctl.registry.db.close()
        self.folder.cleanup()

    def address(self, identity):
        return (self.ctl.registry.active(identity) or self.ctl.registry.pending(identity))["ip"]

    def renumber(self, moves):
        states = {old: self.transport.states.pop(old) for old in moves}
        for old, new in moves.items():
            self.transport.states[new] = states[old]

    async def test_a_moved_purifier_keeps_its_identity_name_and_history(self):
        history = self.ctl.history(self.first)
        self.renumber({FIRST: "192.168.1.90"})
        view = await self.ctl.refresh(self.first)
        self.assertEqual(
            (view["ip"], view["name"], view["room"], view["availability"]), ("192.168.1.90", "A", "salon", "online")
        )
        self.assertEqual(self.ctl.history(self.first), history)
        self.assertEqual(self.transport.writes, [])

    async def test_history_period_uses_existing_minute_samples_for_only_that_purifier(self):
        second = (await self.ctl.add(SECOND, SECRET, "B", ""))["id"]
        now = 2_000_000_000 // 60
        for identity, minutes_ago, value in [
            (self.first, 8 * 1440, 6),
            (self.first, 2 * 1440, 11),
            (self.first, 20, 15),
            (second, 5, 20),
        ]:
            self.ctl.registry.add_sample(identity, now - minutes_ago, value)
        with patch("devices.time", return_value=now * 60):
            self.assertEqual([row["pm25"] for row in self.ctl.history(self.first)], [15])
            self.assertEqual([row["pm25"] for row in self.ctl.history(self.first, days=7)], [11, 15])

    async def test_two_purifiers_that_swapped_addresses_both_recover(self):
        second = (await self.ctl.add(SECOND, SECRET, "B", ""))["id"]
        self.renumber({FIRST: SECOND, SECOND: FIRST})
        self.assertEqual((await self.ctl.refresh(self.first))["availability"], "online")
        self.assertEqual((self.address(self.first), self.address(second)), (SECOND, FIRST))
        self.assertEqual((await self.ctl.refresh(second))["availability"], "online")

    async def test_an_answer_that_fails_the_token_check_never_replaces_the_address(self):
        impostor = "192.168.1.66"
        self.transport.states.pop(FIRST)
        self.ctl.locator = lambda last_ip, identity: [impostor]
        view = await self.ctl.refresh(self.first)
        self.assertEqual((view["ip"], view["availability"]), (FIRST, "offline"))

    async def test_an_unreachable_purifier_is_searched_once_per_interval(self):
        self.transport.states.pop(FIRST)
        with patch("devices.monotonic", return_value=1000.0):
            await self.ctl.refresh(self.first)
            await self.ctl.refresh(self.first)
        self.assertEqual(self.transport.searches, [(FIRST, self.first)])
        with patch("devices.monotonic", return_value=1601.0):
            await self.ctl.refresh(self.first)
        self.assertEqual(len(self.transport.searches), 2)

    async def test_a_reachable_purifier_is_never_searched(self):
        await self.ctl.refresh(self.first)
        self.assertEqual(self.transport.searches, [])

    async def test_a_pending_import_follows_the_current_address(self):
        model = self.transport.states[SECOND]["model"]
        identity = self.transport.states[SECOND]["id"]
        item = type(
            "Item",
            (),
            {"identity": identity, "model": model, "ip": "192.168.1.50", "token": SECRET, "name": "B", "room": ""},
        )
        self.assertEqual(await self.ctl.queue_import(item), "pending")
        view = await self.ctl.refresh(identity)
        self.assertEqual((view["ip"], view["availability"]), (SECOND, "online"))
        self.assertIsNone(self.ctl.registry.pending(identity))

    async def test_a_pending_import_whose_old_address_was_reused_is_searched_again(self):
        other = dict(self.transport.states[SECOND], id="0000beef")
        model = self.transport.states[SECOND]["model"]
        identity = self.transport.states[SECOND]["id"]
        item = type(
            "Item", (), {"identity": identity, "model": model, "ip": SECOND, "token": SECRET, "name": "B", "room": ""}
        )
        self.assertEqual(await self.ctl.queue_import(item), "pending")
        moved = self.transport.states.pop(SECOND)
        self.transport.states[SECOND] = other
        self.assertEqual((await self.ctl.refresh(identity))["availability"], "identityMismatch")
        self.transport.states["192.168.1.77"] = moved
        # Past the interval, not on it: (start + interval) - start can round below the interval.
        with patch("devices.monotonic", return_value=self.ctl.searched[identity] + SEARCH_INTERVAL + 1):
            await monitor_once(self.ctl)
        self.assertEqual(self.address(identity), "192.168.1.77")
        self.assertIsNone(self.ctl.registry.pending(identity))


class LocateTests(unittest.TestCase):
    def test_only_private_subnet_replies_with_the_device_id_are_candidates(self):
        def reply(identity, address, port=54321):
            return HEADER.pack(0x2131, 32, 0, identity, 100) + b"\0" * 16, (address, port)

        class Socket:
            sent = []
            replies = [
                ConnectionResetError(),
                reply(0x111, "192.168.1.7"),
                reply(0x386AF412, "10.0.0.9"),
                reply(0x386AF412, "192.168.1.8", 9),
                (b"short", ("192.168.1.10", 54321)),
                reply(0x386AF412, "192.168.1.44"),
                reply(0x386AF412, "192.168.1.44"),
                TimeoutError(),
            ]

            def __init__(self, *_):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_):
                pass

            def sendto(self, packet, target):
                self.sent.append((packet, target))
                if target[0].endswith(".3"):
                    raise OSError("unreachable")

            def settimeout(self, _):
                pass

            def recvfrom(self, _):
                item = self.replies.pop(0)
                if isinstance(item, Exception):
                    raise item
                return item

        with patch("miot.socket.socket", Socket):
            self.assertEqual(locate("192.168.1.20", "386af412"), ["192.168.1.44"])
        self.assertEqual(len(Socket.sent), 254)
        self.assertEqual({packet for packet, _ in Socket.sent}, {HELLO})
        self.assertTrue(all(host.startswith("192.168.1.") and port == 54321 for _, (host, port) in Socket.sent))
        with self.assertRaises(ValueError):
            locate("8.8.8.8", "386af412")


if __name__ == "__main__":
    unittest.main()

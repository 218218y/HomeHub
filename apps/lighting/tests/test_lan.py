import asyncio
import json
import unittest
from unittest.mock import AsyncMock, patch

import lan


class TestDiscovery(unittest.TestCase):
    def test_requires_matching_source_and_stable_id(self):
        reply = (
            b"HTTP/1.1 200 OK\r\nLocation: yeelight://192.168.10.20:55443\r\n"
            b"Id: 0xABCD\r\nmodel: ceiling4\r\nfw_ver: 45\r\n"
            b"support: get_prop bg_set_bright set_bright\r\n\r\n"
        )
        device = lan.parse_discovery(reply, "192.168.10.20")
        self.assertEqual((device.id, device.model, device.firmware), ("0xabcd", "ceiling4", "45"))
        self.assertIn("bg_set_bright", device.commands)
        self.assertIsNone(lan.parse_discovery(reply, "192.168.10.21"))
        self.assertIsNone(lan.parse_discovery(reply.replace(b"0xABCD", b"invalid"), "192.168.10.20"))


class TestIsolatedTransport(unittest.IsolatedAsyncioTestCase):
    async def test_offline_scope_blocks_all_physical_entry_points(self):
        from contextlib import nullcontext

        from coordinated_power import verified_power_connection

        address = "192.168.10.20"
        with (
            patch.object(lan.hardware_scope, "TEST_SCOPE", "a" * 32),
            patch.object(lan.psutil, "net_if_addrs") as interfaces,
            patch.object(lan.socket, "socket") as socket,
            patch.object(lan, "_AsyncBulb") as bulb,
            patch("coordinated_power.asyncio.open_connection", new_callable=AsyncMock) as connect,
        ):
            self.assertEqual(lan.interfaces(), {})
            self.assertEqual(await lan.discover(), ({}, 0, 0))
            self.assertEqual(await lan.discover(address), ({}, 0, 0))
            with self.assertRaisesRegex(OSError, "Physical Lighting transport is disabled"):
                await lan.search(address, (address,), 1)
            with self.assertRaisesRegex(OSError, "Physical Lighting transport is disabled"):
                lan.AsyncBulb(address, port=lan.PORT, auto_on=False)
            with self.assertRaisesRegex(OSError, "Physical Lighting transport is disabled"):
                async with lan.connection(address):
                    self.fail("A test runtime opened a physical connection")
            # An explicit ownership context must not bypass the transport gate.
            with self.assertRaisesRegex(OSError, "Physical Lighting transport is disabled"):
                async with verified_power_connection(address, "0x1", nullcontext()):
                    self.fail("A test worker opened a physical power connection")
            interfaces.assert_not_called()
            socket.assert_not_called()
            bulb.assert_not_called()
            connect.assert_not_awaited()


class TestLocalProtocol(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.state = {
            "power": "on",
            "bright": "63",
            "flowing": "0",
            "active_mode": "0",
            "bg_power": "on",
            "bg_bright": "32",
            "bg_flowing": "0",
        }
        self.writes = []
        self.methods = []
        self.connections = 0
        self.external_change = False
        self.device = lan.Device(
            "0x1", "127.0.0.1", "fixture", "1", "", ("get_prop", "set_bright", "bg_set_bright", "cron_get")
        )
        server = await asyncio.start_server(self.serve, self.device.ip, 0)
        self.addAsyncCleanup(server.wait_closed)
        self.addCleanup(server.close)
        self.enterContext(patch.object(lan, "PORT", server.sockets[0].getsockname()[1]))

    async def serve(self, reader, writer):
        self.connections += 1
        try:
            while line := await reader.readline():
                request = json.loads(line)
                method, params = request["method"], request["params"]
                self.methods.append(method)
                if method == "get_prop":
                    values = [self.state.get(prop, "") for prop in params]
                elif method == "cron_get":
                    values = []
                else:
                    self.writes.append((method, params[0]))
                    self.state["bright" if method == "set_bright" else "bg_bright"] = str(params[0])
                    if self.external_change:
                        self.state["bg_bright"] = "49"
                    writer.write(b'{"method":"props","params":{"power":"on"}}\r\n')
                    values = ["ok"]
                reply = (json.dumps({"id": request["id"], "result": values}) + "\r\n").encode()
                writer.write(reply[:5])
                await writer.drain()
                await asyncio.sleep(0.01)
                writer.write(reply[5:])
                await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_read_both_channels_and_distinguish_missing_identity(self):
        identified = await lan.probe(self.device.ip, self.device)
        self.assertEqual(identified["lan"], "verified")
        self.assertEqual(identified["state"]["bg_bright"], "32")
        self.assertEqual(identified["device_off_timer"], [])
        direct = await lan.probe(self.device.ip)
        self.assertEqual(direct["lan"], "verified")
        self.assertFalse(direct["identity_confirmed"])
        self.assertIsNone(direct["commands"])
        self.assertEqual(self.writes, [])

    async def test_targeted_discovery_uses_standard_destinations_and_excludes_other_addresses(self):
        target = "192.168.10.22"
        other = "192.168.10.23"
        lamp = lan.Device("0x1", target, "fixture", "1", "", ("get_prop", "set_power"))
        unrelated = lan.Device("0x2", other, "fixture", "1", "", ())
        search = AsyncMock(return_value={lamp.id: lamp, unrelated.id: unrelated})
        with (
            patch.object(lan, "interfaces", return_value={"192.168.10.10": "192.168.10.255"}),
            patch.object(lan, "search", search),
        ):
            devices, _, _ = await lan.discover(target)
        search.assert_awaited_once_with("192.168.10.10", (target, lan.GROUP, "192.168.10.255"), 1.3, target)
        self.assertEqual(devices, {lamp.id: lamp})

    async def test_identified_diagnostic_only_reads_the_confirmed_device(self):
        discovery = AsyncMock(return_value=({self.device.id: self.device}, 1, 1))
        with patch.object(lan, "local_ipv4", return_value=self.device.ip), patch.object(lan, "discover", discovery):
            result = await lan.diagnose(self.device.ip, expected_id="0X1")
        discovery.assert_awaited_once_with(self.device.ip)
        self.assertEqual(result["discovered"], 1)
        self.assertTrue(result["devices"][0]["identity_confirmed"])
        self.assertEqual(result["devices"][0]["state"]["bright"], "63")
        self.assertEqual(self.connections, 1)
        self.assertEqual(self.methods, ["get_prop", "cron_get"])

    async def test_identified_diagnostic_never_probes_absent_or_ambiguous_identities(self):
        other = lan.Device("0x2", self.device.ip, "fixture", "1", "", ())
        with patch.object(lan, "local_ipv4", return_value=self.device.ip):
            for found in ({}, {other.id: other}, {other.id: other, self.device.id: self.device}):
                with (
                    self.subTest(found=found.keys()),
                    patch.object(lan, "discover", AsyncMock(return_value=(found, 1, 1))),
                ):
                    with self.assertRaisesRegex(ValueError, "not uniquely confirmed"):
                        await lan.diagnose(self.device.ip, expected_id=self.device.id)
        self.assertEqual(self.connections, 0)

    async def test_identified_diagnostic_rejects_invalid_target_or_unverified_state(self):
        with patch.object(lan, "discover", new_callable=AsyncMock) as discover:
            for address, identity in ((None, "0x1"), ("192.168.10.20", "lamp"), (self.device.ip, "0x1")):
                with self.subTest(address=address, identity=identity), self.assertRaises(ValueError):
                    await lan.diagnose(address, expected_id=identity)
            discover.assert_not_awaited()
            self.assertEqual(self.connections, 0)
            self.state.clear()
            discover.return_value = ({self.device.id: self.device}, 1, 1)
            with patch.object(lan, "local_ipv4", return_value=self.device.ip):
                with self.assertRaisesRegex(OSError, "did not return a verified state"):
                    await lan.diagnose(self.device.ip, expected_id=self.device.id)
            self.assertEqual(self.methods, ["get_prop"])

    async def test_brightness_isolation_and_restoration(self):
        before = self.state.copy()
        results = await lan.test_brightness(self.device)
        self.assertEqual(self.state, before)
        self.assertTrue(
            all(
                result["channel_isolation_verified"] and result["original_state_verified"]
                for result in results.values()
            )
        )
        self.assertEqual(
            self.writes, [("set_bright", 68), ("set_bright", 63), ("bg_set_bright", 37), ("bg_set_bright", 32)]
        )

    async def test_stops_on_unexpected_state_and_avoids_more_writes(self):
        self.external_change = True
        results = await lan.test_brightness(self.device)
        self.assertFalse(results["main"]["channel_isolation_verified"])
        self.assertFalse(results["main"]["original_state_verified"])
        self.assertEqual(self.writes, [("set_bright", 68)])

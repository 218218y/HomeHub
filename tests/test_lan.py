import asyncio
import json
import unittest
from unittest.mock import patch

import lan


class TestDiscovery(unittest.TestCase):
    def test_requires_matching_source_and_stable_id(self):
        reply = (b"HTTP/1.1 200 OK\r\nLocation: yeelight://192.168.10.20:55443\r\n"
                 b"Id: 0xABCD\r\nmodel: ceiling4\r\nfw_ver: 45\r\n"
                 b"support: get_prop bg_set_bright set_bright\r\n\r\n")
        device = lan.parse_discovery(reply, "192.168.10.20")
        self.assertEqual((device.id, device.model, device.firmware), ("0xabcd", "ceiling4", "45"))
        self.assertIn("bg_set_bright", device.commands)
        self.assertIsNone(lan.parse_discovery(reply, "192.168.10.21"))
        self.assertIsNone(lan.parse_discovery(reply.replace(b"0xABCD", b"invalid"), "192.168.10.20"))


class TestLocalProtocol(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.state = {"power": "on", "bright": "63", "flowing": "0", "active_mode": "0",
                      "bg_power": "on", "bg_bright": "32", "bg_flowing": "0"}
        self.writes = []
        self.external_change = False
        self.device = lan.Device("0x1", "127.0.0.1", "fixture", "1", "",
                                 ("get_prop", "set_bright", "bg_set_bright", "cron_get"))
        server = await asyncio.start_server(self.serve, self.device.ip, 0)
        self.addAsyncCleanup(server.wait_closed)
        self.addCleanup(server.close)
        self.enterContext(patch.object(lan, "PORT", server.sockets[0].getsockname()[1]))

    async def serve(self, reader, writer):
        try:
            while line := await reader.readline():
                request = json.loads(line)
                method, params = request["method"], request["params"]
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
                await asyncio.sleep(.01)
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

    async def test_brightness_isolation_and_restoration(self):
        before = self.state.copy()
        results = await lan.test_brightness(self.device)
        self.assertEqual(self.state, before)
        self.assertTrue(all(result["channel_isolation_verified"] and result["original_state_verified"]
                            for result in results.values()))
        self.assertEqual(self.writes, [("set_bright", 68), ("set_bright", 63),
                                       ("bg_set_bright", 37), ("bg_set_bright", 32)])

    async def test_stops_on_unexpected_state_and_avoids_more_writes(self):
        self.external_change = True
        results = await lan.test_brightness(self.device)
        self.assertFalse(results["main"]["channel_isolation_verified"])
        self.assertFalse(results["main"]["original_state_verified"])
        self.assertEqual(self.writes, [("set_bright", 68)])

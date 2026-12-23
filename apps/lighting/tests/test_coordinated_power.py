import asyncio
import base64
import http.client
import json
import unittest
from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import lan
from coordinated_power import PowerWire, verified_power_connection
from power_execution import PowerProject

PLAN = {"occurrenceUtc": "2026-12-07T02:00:00.000001Z", "deviceRevision": 2, "definitionRevision": 13, "power": True}


class CoordinatorConfigurationTests(unittest.TestCase):
    def test_only_canonical_https_coordinator_origins_are_allowed(self):
        claims = base64.urlsafe_b64encode(b'{"role":"authenticated"}').rstrip(b"=").decode("ascii")
        config = {
            "home": str(uuid4()),
            "node": str(uuid4()),
            "publishableKey": "sb_publishable_fixture",
            "accessToken": f"fixture.{claims}.signature",
        }
        for hostname in ("coordinator.home.arpa", "a" * 63 + ".home.arpa", "abcdefghijklmnopqrst.supabase.co"):
            with self.subTest(hostname=hostname), patch("power_execution.http.client.HTTPSConnection") as connect:
                PowerProject.configured({**config, "origin": f"https://{hostname}"}).target()
                connect.assert_called_once_with(hostname, timeout=5)
        for origin in (
            "https://coordinator.home.arpa:443",
            "https://coordinator.home.arpa/",
            "https://user@coordinator.home.arpa",
            "http://coordinator.home.arpa",
            "https://-coordinator.home.arpa",
            "https://coordinator.home.arpa.example.org",
            "https://a.coordinator.home.arpa",
            "https://" + "a" * 64 + ".home.arpa",
        ):
            with self.subTest(origin=origin), self.assertRaisesRegex(ValueError, "coordination project"):
                PowerProject.configured({**config, "origin": origin})

    def test_claim_begin_and_finish_reuse_one_verified_project_connection(self):
        calls = []

        class Coordinator(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                calls.append((self.client_address[1], self.path.rsplit("_", 1)[1]))
                body = b"null" if len(calls) == 1 else b'"verified"'
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Coordinator) as server:
            listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
            listener.start()
            project = PowerProject(
                lambda: http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=1),
                str(uuid4()),
                str(uuid4()),
                "fixture",
                "fixture",
            )
            try:
                for operation in ("claim", "begin", "finish"):
                    project._post(operation, {})
            finally:
                project.close()
                server.shutdown()
                listener.join()
        self.assertEqual([operation for _, operation in calls], ["claim", "begin", "finish"])
        self.assertEqual(len({port for port, _ in calls}), 1)

    def test_begin_round_trip_remains_inside_the_single_send_budget(self):
        async def simulate(delay_ms):
            project = PowerProject(None, str(uuid4()), str(uuid4()), "fixture", "fixture")
            claim = {
                "id": str(uuid4()),
                "token": str(uuid4()),
                "vendorRef": "0x23",
                "power": True,
                "occurrenceUtc": PLAN["occurrenceUtc"],
            }
            writes = []

            async def set_main_power(power, guard):
                if guard():
                    writes.append(power)
                    self.assertFalse(guard())
                    return power
                return None

            wire = AsyncMock()
            wire.set_main_power.side_effect = set_main_power
            elapsed = delay_ms * 1_000_000
            with (
                patch.object(project, "_post", side_effect=[claim, {"budgetMs": 1000}, "verified"]) as rpc,
                patch("power_execution.time.time_ns", side_effect=[0, elapsed, elapsed]),
                patch("power_execution.time.monotonic_ns", side_effect=[0, elapsed, elapsed]),
            ):
                receipt = await project.execute(wire, str(uuid4()), "0x23", PLAN)
            return receipt["outcome"], writes, rpc.call_args.args[1]["p_observed"]

        for latency in (50, 150, 300, 800, 1000, 1500):
            with self.subTest(begin_round_trip_ms=latency):
                expected = ("verified", [True], True) if latency < 1000 else ("uncertain", [], None)
                self.assertEqual(asyncio.run(simulate(latency)), expected)


class CoordinatedPowerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.messages = []
        self.power = False
        self.reject_ack = False
        self.reader_done = asyncio.Event()

        async def target(reader, writer):
            try:
                while frame := await reader.readline():
                    message = json.loads(frame)
                    self.messages.append((message["method"], message["params"]))
                    if message["method"] == "set_power":
                        self.power = message["params"][0] == "on"
                        content = (
                            {"error": {"message": "fixture acknowledgment loss"}}
                            if self.reject_ack
                            else {"result": ["ok"]}
                        )
                    else:
                        content = {
                            "result": [
                                ("on" if self.power else "off") if name in {"main_power", "power"} else ""
                                for name in message["params"]
                            ]
                        }
                    writer.write(json.dumps({"id": message["id"], **content}).encode("ascii") + b"\r\n")
                    await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()
                self.reader_done.set()

        self.server = await asyncio.start_server(target, "127.0.0.1", 0)
        self.addAsyncCleanup(self.server.wait_closed)
        self.addCleanup(self.server.close)
        self.reader, self.writer = await asyncio.open_connection(
            "127.0.0.1", self.server.sockets[0].getsockname()[1], limit=8192
        )
        self.wire = PowerWire(self.reader, self.writer)

    async def asyncTearDown(self):
        self.writer.close()
        await self.writer.wait_closed()
        await asyncio.wait_for(self.reader_done.wait(), 2)

    async def test_guard_runs_at_the_wire_and_expired_permit_sends_nothing(self):
        self.assertFalse(await self.wire.read_main_power())
        self.assertIsNone(await self.wire.set_main_power(True, lambda: False))
        with self.assertRaises(ValueError):
            await self.wire.set_main_power(True, lambda: True)
        self.assertEqual([method for method, _ in self.messages], ["get_prop"])
        self.assertFalse(self.power)

    async def test_lost_acknowledgment_reads_the_same_connection_without_retrying(self):
        self.reject_ack = True
        self.assertFalse(await self.wire.read_main_power())
        self.assertTrue(await self.wire.set_main_power(True, lambda: True))
        self.assertEqual([method for method, _ in self.messages], ["get_prop", "set_power", "get_prop"])
        self.assertEqual(self.messages[1][1], ["on", "sudden", 0])

    async def test_wrong_identity_is_rejected_before_connecting(self):
        address = "192.168.1.50"
        other = lan.Device("0x456", address, "fixture", "", "", ("get_prop", "set_power"))
        with (
            patch("hardware_ownership.hold_hardware", side_effect=nullcontext),
            patch.object(lan, "discover", return_value=({other.id: other}, 1, 1)),
            patch("coordinated_power.asyncio.open_connection", new_callable=AsyncMock) as connect,
        ):
            with self.assertRaises(ValueError):
                async with verified_power_connection(address, "0x123"):
                    self.fail("A different device was accepted")
        connect.assert_not_awaited()

    async def test_lost_begin_response_never_reaches_the_lamp(self):
        device, execution, token = (str(uuid4()) for _ in range(3))
        project = PowerProject(None, str(uuid4()), str(uuid4()), "test", "test")
        claim = {
            "id": execution,
            "token": token,
            "vendorRef": "0x123",
            "power": True,
            "occurrenceUtc": PLAN["occurrenceUtc"],
        }
        with patch.object(project, "_post", side_effect=[claim, TimeoutError()]) as rpc:
            result = await project.execute(self.wire, device, "0x123", PLAN)
        self.assertEqual(
            (result["outcome"], result["occurrenceUtc"], result["evidence"]),
            ("uncertain", claim["occurrenceUtc"], "beginUnconfirmed"),
        )
        self.assertIsNotNone(result["timingsMs"]["begin"])
        self.assertIsNone(result["timingsMs"]["wire"])
        self.assertEqual([call.args[0] for call in rpc.call_args_list], ["plan_claim", "begin"])
        self.assertEqual(
            rpc.call_args_list[0].args[1],
            {
                "p_version": 2,
                "p_device": device,
                "p_occurrence": PLAN["occurrenceUtc"],
                "p_device_revision": 2,
                "p_definition_revision": 13,
                "p_power": True,
            },
        )
        self.assertEqual(self.messages, [])

    async def test_late_begin_response_reports_unknown_without_writing(self):
        device, execution, token = (str(uuid4()) for _ in range(3))
        project = PowerProject(None, str(uuid4()), str(uuid4()), "test", "test")
        claim = {
            "id": execution,
            "token": token,
            "vendorRef": "0x123",
            "power": True,
            "occurrenceUtc": PLAN["occurrenceUtc"],
        }
        with (
            patch.object(project, "_post", side_effect=[claim, {"budgetMs": 1}, "unknown"]) as rpc,
            patch("power_execution.time.time_ns", side_effect=[0, 2_000_000]),
        ):
            result = await project.execute(self.wire, device, "0x123", PLAN)
        self.assertEqual(
            (result["outcome"], result["occurrenceUtc"], result["evidence"]),
            ("uncertain", claim["occurrenceUtc"], "notSent"),
        )
        self.assertEqual(rpc.call_args.args, ("finish", {"p_id": execution, "p_token": token, "p_observed": None}))
        self.assertEqual(self.messages, [])

    async def test_a_different_occurrence_or_action_never_obtains_a_send_permit(self):
        project = PowerProject(None, str(uuid4()), str(uuid4()), "test", "test")
        claim = {
            "id": str(uuid4()),
            "token": str(uuid4()),
            "vendorRef": "0x123",
            "power": True,
            "occurrenceUtc": "2026-12-07T02:00:00.000002Z",
        }
        for incorrect in (claim, {**claim, "occurrenceUtc": PLAN["occurrenceUtc"], "power": False}):
            with patch.object(project, "_post", return_value=incorrect) as rpc:
                with self.assertRaisesRegex(ValueError, "dispatch claim"):
                    await project.execute(self.wire, str(uuid4()), "0x123", PLAN)
                rpc.assert_called_once()
        self.assertEqual(self.messages, [])

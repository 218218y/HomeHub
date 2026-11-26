import asyncio
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from aioswitcher.api import Command
from aioswitcher.device import DeviceState, DeviceType, SwitcherPowerPlug
from aioswitcher.device.tools import seconds_to_duration_string
from fastapi.testclient import TestClient

from application import create_app
from control import Control, DeviceError, revision, serialize_schedules, timer_matches
from store import Store


class SilentBridge:
    def __init__(self, receive):
        self.receive = receive

    async def start(self):
        self.receive(plug())

    async def stop(self):
        pass


def plug(ip="192.168.1.20", state=DeviceState.OFF):
    return SwitcherPowerPlug(
        device_type=DeviceType.POWER_PLUG, device_state=state, device_id="fake-id",
        device_key="test-private-key", ip_address=ip, mac_address="00:00:00:00:00:11",
        name="שקע בדיקה", token_needed=False, power_consumption=0, electric_current=0.0,
    )


class ControlTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = Store(":memory:")
        self.addCleanup(self.store.db.close)
        self.control = Control(self.store)
        self.control.observe(plug())
        self.uid = self.control.snapshot()["devices"][0]["id"]

    async def test_state_verification_after_ack_loss_without_repeating_write(self):
        calls = []

        async def call(live, method, *args):
            calls.append((method, args))
            if method == "control_device":
                raise TimeoutError
            return SimpleNamespace(state=DeviceState.ON, power_consumption=14)

        with patch.object(self.control, "call", call):
            result = await self.control.power(self.uid, True)
        self.assertEqual(result, "verified")
        self.assertEqual(calls, [("control_device", (Command.ON, 0)), ("get_state", ())])
        self.assertEqual(self.control.snapshot()["devices"][0]["watts"], 14)
        self.assertEqual(self.store.history()[0]["result"], "verified")

    async def test_unconfirmed_write_reports_actual_state_and_releases_device(self):
        async def call(live, method, *args):
            return SimpleNamespace(state=DeviceState.OFF, power_consumption=0)

        with patch.object(self.control, "call", call):
            result = await self.control.power(self.uid, True)
        row = self.control.snapshot()["devices"][0]
        self.assertEqual((result, row["state"], row["busy"]), ("unverified", "off", False))

    async def test_simultaneous_commands_and_unsupported_timer(self):
        entered, resume = asyncio.Event(), asyncio.Event()

        async def call(live, method, *args):
            entered.set()
            await resume.wait()
            return SimpleNamespace(state=DeviceState.ON)

        with self.assertRaisesRegex(DeviceError, "unsupported"):
            await self.control.power(self.uid, True, 30)
        with patch.object(self.control, "call", call):
            task = asyncio.create_task(self.control.power(self.uid, True))
            await entered.wait()
            with self.assertRaisesRegex(DeviceError, "busy"):
                await self.control.power(self.uid, False)
            resume.set()
            self.assertEqual(await task, "verified")

    async def test_schedule_write_requires_current_revision_and_verifies_exact_change(self):
        calls = []
        old = {"id": "10", "start": "14:00", "end": "15:00", "days": [2], "enabled": False}

        async def call(live, method, *args):
            calls.append((method, args))
            return [] if ("delete_schedule", ("a",)) in calls else [old]

        with patch.object(self.control, "call", call), patch("control.serialize_schedules", lambda value: value):
            with self.assertRaisesRegex(DeviceError, "schedule_changed"):
                await self.control.schedules(self.uid, expected="a" * 24, delete="10")
            self.assertEqual(calls, [("get_schedules", ())])
            result = await self.control.schedules(self.uid, expected=revision([old]), delete="10")
        self.assertEqual(result, "verified")
        self.assertEqual(calls[-2:], [("delete_schedule", ("a",)), ("get_schedules", ())])

    async def test_schedule_create_preserves_existing_and_read_failure_releases_device(self):
        async def unavailable(*args):
            raise TimeoutError

        with patch.object(self.control, "call", unavailable):
            with self.assertRaisesRegex(DeviceError, "schedule_read"):
                await self.control.schedules(self.uid, expected="a" * 24, new={})
        self.assertFalse(self.control.target(self.uid).busy)
        old = {"id": "1", "start": "14:00", "end": "15:00", "days": [2], "enabled": False}
        new = {"start": "22:00", "end": "01:00", "days": [6], "enabled": True}
        rows = iter([[old], None, [old, {"id": "2", **new}]])

        async def call(*args):
            return next(rows)

        with patch.object(self.control, "call", call), patch("control.serialize_schedules", lambda value: value):
            result = await self.control.schedules(self.uid, expected=revision([old]), new=new)
        self.assertEqual(result, "verified")

    async def test_toggle_verifies_slot_and_preserves_one_time_timestamp(self):
        item = SimpleNamespace(schedule_id="10", start_time="14:00", end_time="15:00", days=[])
        original = bytes.fromhex("0a000000112233445566778800000000")

        def response(record):
            return SimpleNamespace(unparsed_response=bytes(45) + record + bytes(4),
                                   successful=True, schedules=[item])

        before = response(original)
        expected = revision(serialize_schedules(before))
        for time_bytes, wanted in [(original[2:], "verified"), (bytes(14), "unverified")]:
            after = response(original[:1] + b"\x01" + time_bytes)
            calls = []

            async def call(live, method, *args):
                calls.append((method, args))
                if method == "set_schedule_enabled":
                    raise TimeoutError
                return before if len(calls) == 1 else after

            with patch.object(self.control, "call", call):
                result = await self.control.schedules(self.uid, expected=expected, toggle=("10", True))
            self.assertEqual(result, wanted)
            self.assertEqual(calls, [("get_schedules", ()), ("set_schedule_enabled", (original, True)),
                                     ("get_schedules", ())])

    async def test_auto_shutdown_verifies_short_and_disabled_settings(self):
        seconds = 3660
        writes = []

        async def call(live, method, *args):
            nonlocal seconds
            if method == "get_state":
                return SimpleNamespace(auto_shutdown=seconds_to_duration_string(seconds))
            writes.append((method, args))
            seconds = args[0] * 60
            raise TimeoutError

        with patch.object(self.control, "call", call):
            self.assertEqual(await self.control.auto_shutdown(self.uid), {"seconds": 3660})
            with self.assertRaisesRegex(DeviceError, "auto_shutdown_changed"):
                await self.control.auto_shutdown(self.uid, 1, 3600)
            self.assertEqual(await self.control.auto_shutdown(self.uid, 1, 3660), {"result": "verified", "seconds": 60})
            self.assertEqual(await self.control.auto_shutdown(self.uid, 0, 60), {"result": "verified", "seconds": 0})
            self.assertEqual(writes, [("set_plug_auto_shutdown", (1,)), ("set_plug_auto_shutdown", (0,))])

    def test_address_changes_and_stale_state(self):
        self.control.observe(plug(ip="192.168.1.88", state=DeviceState.ON))
        row, = self.control.snapshot()["devices"]
        self.assertEqual(row["id"], self.uid)
        self.assertEqual(self.control.target(self.uid).device.ip_address, "192.168.1.88")
        self.control.live[self.uid].seen -= 90
        row, = self.control.snapshot()["devices"]
        self.assertEqual((row["state"], row["online"]), (None, False))
        self.assertTrue(timer_matches("00:29:59", 30))
        self.assertFalse(timer_matches("01:00:00", 30))

    def test_schedule_parser_reports_enabled_and_rejects_short_packets(self):
        item = SimpleNamespace(schedule_id="1", start_time="12:00", end_time="13:00", days=[])
        packet = bytes(45) + bytes.fromhex("0101") + bytes(14 + 4)
        response = SimpleNamespace(unparsed_response=packet, successful=True, schedules=[item])
        self.assertEqual(serialize_schedules(response)[0]["enabled"], True)
        response.unparsed_response = packet[:-1]
        with self.assertRaisesRegex(DeviceError, "schedule_read"):
            serialize_schedules(response)


class ApiTests(unittest.TestCase):
    def test_origin_checks_strict_inputs_and_lan_secrets(self):
        origin = "http://127.0.0.1:38735"
        legit = {"Origin": origin, "X-Switcher-Client": "web"}
        with tempfile.TemporaryDirectory() as folder:
            app = create_app(Path(folder) / "test.sqlite3", control_factory=lambda store, token:
                             Control(store, token, bridge_factory=SilentBridge))
            with TestClient(app, base_url=origin) as client:
                response = client.get("/api/devices")
                self.assertNotIn("test-private-key", response.text)
                self.assertNotIn("192.168.1.20", response.text)
                self.assertNotIn("fake-id", response.text)
                uid = response.json()["devices"][0]["id"]
                route = f"/api/devices/{uid}/power"
                self.assertEqual(client.get("/api/devices", headers={"Host": "example.com:38735"}).status_code, 403)
                self.assertEqual(client.post(route, json={"on": True}).status_code, 403)
                self.assertEqual(client.post(route, json={"on": True},
                                             headers={**legit, "Origin": "https://example.com"}).status_code, 403)
                self.assertEqual(client.post(route, json={"on": "false"}, headers=legit).status_code, 422)
                self.assertEqual(client.post(route, json={"on": False, "minutes": 3}, headers=legit).status_code, 422)
                saved = client.patch(f"/api/devices/{uid}/preferences", headers=legit,
                                     json={"alias": "מטבח", "room": "", "favorite": True})
                self.assertEqual(saved.status_code, 200)
                self.assertEqual(client.get("/api/devices").json()["devices"][0]["alias"], "מטבח")


if __name__ == "__main__":
    unittest.main()

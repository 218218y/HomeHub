import asyncio
import os
import re
import sqlite3
import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aioswitcher.api import Command
from aioswitcher.device import DeviceState, DeviceType, SwitcherPowerPlug
from aioswitcher.device.tools import seconds_to_duration_string
from fastapi.testclient import TestClient

from application import WEB, create_app
from control import Control, DeviceError, Reading, timer_matches
from protocol import (
    ISRAEL,
    Counters,
    DeviceApi,
    DiscoveryBridge,
    local_clock_stamp,
    next_schedule,
    schedule_records,
    schedule_revision,
    schedule_view,
)
from schedule_change import DeletedSchedule, EditedSchedule, NewSchedule, SwitchedSchedule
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
        device_type=DeviceType.POWER_PLUG,
        device_state=state,
        device_id="fake-id",
        device_key="test-private-key",
        ip_address=ip,
        mac_address="00:00:00:00:00:11",
        name="שקע בדיקה",
        token_needed=False,
        power_consumption=0,
        electric_current=0.0,
    )


def slot(number, start="14:00", end="15:00", mask=0, enabled=False, day=date(2026, 11, 26), extra=bytes(4)):
    times = b"".join(local_clock_stamp(day, value).to_bytes(4, "little") for value in (start, end))
    return bytes([number, enabled, mask, 1]) + times + extra


def schedules_response(*records):
    return SimpleNamespace(
        unparsed_response=bytes(45) + b"".join(records) + bytes(4),
        successful=True,
        schedules=[SimpleNamespace(schedule_id=str(record[0])) for record in records],
    )


class ControlTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = Store(Path(":memory:"))
        self.addCleanup(self.store.db.close)
        self.control = Control(self.store)
        self.control.observe(plug())
        self.uid = self.control.snapshot()["devices"][0]["id"]

    def report(self, now, on, left=0, ran=0, limit=1800):
        with (
            patch("control.time.time", return_value=now),
            patch("control.time.monotonic", return_value=now),
            patch("store.time.time", return_value=now),
        ):
            self.control.observe(plug(state=DeviceState.ON if on else DeviceState.OFF), Counters(left, ran, limit))

    def observed(self):
        return [(row["action"], row["cause"], row["at"], row["seconds"]) for row in reversed(self.store.history())]

    def begin_silent(self, now):
        """The service has started and heard that the device is off."""
        self.control.live.clear()
        self.report(now, False, ran=31)
        self.assertEqual(self.store.history(), [])

    async def test_run_ends_by_auto_shutdown_timer_or_hand(self):
        start = datetime(2026, 12, 30, 16, 50, tzinfo=ISRAEL).timestamp()
        self.begin_silent(start)
        self.report(start + 1, True, 1800, 0)
        self.report(start + 50, True, 1751, 49)
        for second in range(100, 1801, 50):
            self.report(start + second, True, 1801 - second, second - 1)
        self.report(start + 1802, False, ran=1800)
        self.report(start + 1840, True, 600, 2)
        for second in range(1880, 2440, 40):
            self.report(start + second, True, 2438 - second, second - 1838)
        self.report(start + 2439, False, ran=600)
        self.report(start + 2450, True, 1790, 10)
        self.report(start + 2470, False, ran=20)
        self.assertEqual(
            self.observed(),
            [
                ("on", "person", start + 1, None),
                ("off", "auto_shutdown", start + 1801, 1800),
                ("on", "timer", start + 1838, None),
                ("off", "timer", start + 2438, 600),
                ("on", "person", start + 2440, None),
                ("off", "person", start + 2460, 20),
            ],
        )
        self.assertEqual(self.store.history(alerts=True), [])

    async def test_missed_changes_have_a_time_only_when_the_counters_prove_it(self):
        start = datetime(2026, 12, 30, 16, 50, tzinfo=ISRAEL).timestamp()
        self.begin_silent(start)
        # It was switched on while the computer slept, and a restart does not repeat the line.
        self.report(start + 1000, True, 1500, 300)
        self.control.live.clear()
        self.report(start + 1200, True, 1300, 500)
        # Less than a run has passed, so the run that ended is the one that was seen.
        self.report(start + 2600, False, ran=1800)
        self.report(start + 2700, True, 1799, 1)
        # Another run could have ended meanwhile.
        self.report(start + 9000, False, ran=1800)
        self.report(start + 9100, False, ran=1800)
        self.assertEqual(
            self.observed(),
            [
                ("on", "person", start + 700, None),
                ("off", "auto_shutdown", start + 2500, 1800),
                ("on", "person", start + 2699, None),
                ("off", "unseen", start + 9000, None),
            ],
        )

    async def test_command_of_this_service_is_not_repeated_as_a_report(self):
        now = datetime(2026, 12, 30, 16, 50, tzinfo=ISRAEL).timestamp()
        self.begin_silent(now)
        with patch("store.time.time", return_value=now + 5):
            self.store.finish(self.store.begin(self.uid, "on"), "unverified")
        live = self.control.live[self.uid]
        live.reading = Reading(now + 6, "unknown", None, None, None)
        self.report(now + 7, True, 1799, 1)
        live.defer_broadcast = True
        self.report(now + 8, False, ran=2)
        live.defer_broadcast = False
        self.assertEqual([row["result"] for row in self.store.history()], ["unverified"])

    async def test_schedule_explains_a_change_after_one_read(self):
        begin = datetime(2026, 12, 30, 23, 30, tzinfo=ISRAEL).timestamp()
        # Wednesday 23:30 until Thursday 00:15.
        weekly = slot(2, "23:30", "00:15", 1 << 3, True)
        self.assertEqual(schedule_view(weekly)["days"], [2])
        self.begin_silent(begin - 30)
        calls = []

        async def call(live, method, *args):
            calls.append(method)
            return schedules_response(weekly)

        with (
            patch.object(self.control, "call", call),
            patch("control.time.monotonic", return_value=begin + 20),
        ):
            self.report(begin + 3, True, 2700, 1)
            self.assertEqual(self.observed()[0][1], "timer")
            task = asyncio.create_task(self.control.explain())
            while self.store.history()[0]["cause"] != "schedule":  # noqa: ASYNC110
                await asyncio.sleep(0)
            for second in range(40, 2700, 40):
                self.report(begin + second, True, 2702 - second, second - 2)
            self.report(begin + 2703, False, ran=2700)
            task.cancel()
        self.assertEqual(calls, ["get_schedules"])
        self.assertEqual(self.observed()[1][:2], ("off", "schedule"))

    async def test_bridge_hands_over_the_counters_of_the_same_broadcast(self):
        received = []
        bridge = DiscoveryBridge(lambda device, counters: received.append((device.name, counters)))
        message = bytes(147) + b"".join(value.to_bytes(4, "little") for value in (0, 1800, 3660)) + bytes(6)
        bridge._read(lambda data, address: bridge._on_device(plug()), message, "192.168.1.20")
        self.assertEqual(received, [("שקע בדיקה", Counters(0, 1800, 3660))])

    async def test_meter_collects_broadcasts_for_the_right_device(self):
        self.control.meter = type(self.control.meter)(self.store, 55)
        with patch("energy.time.time", return_value=1000):
            self.control.observe(plug())
        with (
            patch("energy.time.time", return_value=1030),
            patch("control.time.monotonic", return_value=self.control.live[self.uid].seen + 30),
        ):
            self.control.observe(plug())
        row = self.store.db.execute("SELECT SUM(seconds), SUM(watt_seconds) FROM energy_minutes").fetchone()
        self.assertEqual(tuple(row), (30, 0))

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
        old = slot(10, mask=8)

        async def call(live, method, *args):
            calls.append((method, args))
            return schedules_response() if ("delete_schedule", ("a",)) in calls else schedules_response(old)

        with patch.object(self.control, "call", call):
            with self.assertRaisesRegex(DeviceError, "schedule_changed"):
                await self.control.change_schedule(self.uid, "a" * 24, DeletedSchedule("10"))
            self.assertEqual(calls, [("get_schedules", ())])
            result = await self.control.change_schedule(self.uid, schedule_revision({"10": old}), DeletedSchedule("10"))
        self.assertEqual(result, "verified")
        self.assertEqual(calls[-2:], [("delete_schedule", ("a",)), ("get_schedules", ())])

    async def test_schedule_create_preserves_existing_and_read_failure_releases_device(self):
        async def unavailable(*args):
            raise TimeoutError

        with patch.object(self.control, "call", unavailable):
            with self.assertRaisesRegex(DeviceError, "schedule_read"):
                await self.control.change_schedule(self.uid, "a" * 24, NewSchedule({}))
        self.assertFalse(self.control.target(self.uid).busy)
        old = slot(1, mask=8)
        new = {"start": "22:00", "end": "01:00", "days": [6], "enabled": True}
        added = None

        async def call(live, method, *args):
            nonlocal added
            if method == "create_weekly":
                start, end, days = args
                self.assertEqual(days, [6])
                added = bytes([2, 1, 128, 1]) + start.to_bytes(4, "little") + end.to_bytes(4, "little") + bytes(4)
                return None
            return schedules_response(old, added) if added else schedules_response(old)

        with patch.object(self.control, "call", call):
            result = await self.control.change_schedule(self.uid, schedule_revision({"1": old}), NewSchedule(new))
        self.assertEqual(result, "verified")

    async def test_toggle_verifies_slot_and_preserves_one_time_timestamp(self):
        original = slot(10)
        before = schedules_response(original)
        expected = schedule_revision({"10": original})
        for time_bytes, wanted in [(original[2:], "verified"), (bytes(14), "unverified")]:
            updated = original[:1] + b"\x01" + original[2:]
            after = schedules_response(original[:1] + b"\x01" + time_bytes)
            calls = []

            async def call(live, method, *args):
                calls.append((method, args))
                if method == "update_schedule":
                    raise TimeoutError
                return before if len(calls) == 1 else after

            with patch.object(self.control, "call", call):
                result = await self.control.change_schedule(self.uid, expected, SwitchedSchedule("10", True))
            self.assertEqual(result, wanted)
            self.assertEqual(calls, [("get_schedules", ()), ("update_schedule", (updated,)), ("get_schedules", ())])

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
                await self.control.set_auto_shutdown(self.uid, 1, 3600)
            self.assertEqual(
                await self.control.set_auto_shutdown(self.uid, 1, 3660), {"result": "verified", "seconds": 60}
            )
            self.assertEqual(
                await self.control.set_auto_shutdown(self.uid, 0, 60), {"result": "verified", "seconds": 0}
            )
            self.assertEqual(writes, [("set_plug_auto_shutdown", (1,)), ("set_plug_auto_shutdown", (0,))])

    def test_address_changes_and_stale_state(self):
        self.control.observe(plug(ip="192.168.1.88", state=DeviceState.ON))
        (row,) = self.control.snapshot()["devices"]
        self.assertEqual(row["id"], self.uid)
        self.assertEqual(self.control.target(self.uid).device.ip_address, "192.168.1.88")
        self.control.live[self.uid].seen -= 90
        (row,) = self.control.snapshot()["devices"]
        self.assertEqual((row["state"], row["online"]), (None, False))
        self.assertTrue(timer_matches("00:29:59", 30))
        self.assertFalse(timer_matches("01:00:00", 30))

    def test_schedule_parser_reports_enabled_and_rejects_short_packets(self):
        item = SimpleNamespace(schedule_id="1", start_time="12:00", end_time="13:00", days=[])
        packet = bytes(45) + bytes.fromhex("0101") + bytes(14 + 4)
        response = SimpleNamespace(unparsed_response=packet, successful=True, schedules=[item])
        self.assertEqual(schedule_view(schedule_records(response)["1"])["enabled"], True)
        response.unparsed_response = packet[:-1]
        with self.assertRaisesRegex(DeviceError, "schedule_read"):
            schedule_records(response)

    async def test_edit_in_place_preserves_slot_and_verifies_untouched_records(self):
        original = slot(3, mask=8, extra=bytes.fromhex("04030201"))
        other = slot(4)
        expected = schedule_revision({"3": original, "4": other})
        revised = original
        tamper = False
        calls = []

        async def call(live, method, *args):
            nonlocal revised
            calls.append(method)
            if method == "update_schedule":
                revised = args[0]
                return None
            if revised != original and tamper:
                return schedules_response(revised, slot(4, day=date(2026, 11, 27)))
            return schedules_response(revised, other)

        with patch.object(self.control, "call", call):
            for tamper in (False, True):
                revised = original
                calls.clear()
                result = await self.control.change_schedule(
                    self.uid, expected, EditedSchedule("3", {"start": "14:25", "end": "15:00", "days": [1, 2]})
                )
                self.assertEqual(result, "unverified" if tamper else "verified")
                self.assertEqual(revised[8:], original[8:])
                self.assertEqual(revised[:2], original[:2])
                self.assertEqual(schedule_view(revised)["start"], "14:25")
                self.assertEqual(calls, ["get_schedules", "update_schedule", "get_schedules"])

    async def test_one_time_date_change_rejects_write(self):
        old, changed = slot(1), slot(1, day=date(2026, 11, 27))
        with patch.object(self.control, "call", AsyncMock(return_value=schedules_response(changed))) as call:
            with self.assertRaisesRegex(DeviceError, "schedule_changed"):
                await self.control.change_schedule(self.uid, schedule_revision({"1": old}), DeletedSchedule("1"))
            self.assertEqual(call.await_count, 1)
        self.assertEqual(schedule_view(old)["start"], schedule_view(changed)["start"])
        self.assertNotEqual(schedule_view(old)["start_at"], schedule_view(changed)["start_at"])

    async def test_udp_during_read_and_failed_write(self):
        async def call(live, method, *args):
            if method == "get_schedules":
                self.control.observe(plug(state=DeviceState.ON))
                return schedules_response()
            if method == "control_device":
                self.control.observe(plug(state=DeviceState.ON))
            raise TimeoutError

        with patch.object(self.control, "call", call):
            await self.control.schedules(self.uid)
            self.assertEqual(self.control.snapshot()["devices"][0]["state"], "on")
            self.assertEqual(await self.control.power(self.uid, False), "unverified")
        snapshot = self.control.snapshot()
        self.assertEqual(snapshot["devices"][0]["state"], "on")
        self.assertEqual(snapshot["alerts"][0]["action"], "off")

    async def test_refresh_is_read_only_and_definite_failure_is_distinct(self):
        call = AsyncMock(return_value=SimpleNamespace(state=DeviceState.OFF))
        with patch.object(self.control, "call", call):
            self.assertEqual((await self.control.refresh(self.uid))["state"], "off")
        self.assertEqual(call.await_args.args[1:], ("get_state",))

        async def reject(live, method, *args):
            if method == "control_device":
                raise DeviceError("not_sent")
            return SimpleNamespace(state=DeviceState.OFF)

        with patch.object(self.control, "call", reject):
            self.assertEqual(await self.control.power(self.uid, False), "failed")

    async def test_cancellation_and_storage_failure_do_not_hold_busy(self):
        entered = asyncio.Event()

        async def blocked(*args):
            entered.set()
            await asyncio.Future()

        with patch.object(self.control, "call", blocked):
            task = asyncio.create_task(self.control.power(self.uid, False))
            await entered.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertFalse(self.control.target(self.uid).busy)
        self.assertEqual(self.store.history(alerts=True)[0]["result"], "unverified")
        with (
            patch.object(self.store, "begin", side_effect=sqlite3.OperationalError),
            patch.object(self.control, "call", AsyncMock()) as call,
        ):
            with self.assertRaisesRegex(DeviceError, "storage_unavailable"):
                await self.control.power(self.uid, False)
            call.assert_not_awaited()

    async def test_failed_journal_completion_keeps_hardware_result_and_pending_record(self):
        state = SimpleNamespace(state=DeviceState.ON)
        with (
            patch.object(self.control, "call", AsyncMock(return_value=state)),
            patch.object(self.store, "finish", side_effect=sqlite3.OperationalError),
        ):
            self.assertEqual(await self.control.power(self.uid, True), "verified")
        snap = self.control.snapshot()
        self.assertTrue(snap["storage_error"])
        self.assertFalse(snap["devices"][0]["busy"])
        self.assertEqual(self.store.history()[0]["result"], "pending")

    async def test_refresh_discards_response_from_previous_ip(self):
        original = self.control.target(self.uid).device.ip_address
        attempts = []
        control = self.control

        class API:
            def __init__(self, device_type, ip, *args):
                self.ip = ip

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            async def get_state(self):
                attempts.append(self.ip)
                if self.ip == original:
                    control.observe(plug(ip="192.168.1.88"))
                    return SimpleNamespace(successful=True, state=DeviceState.ON)
                return SimpleNamespace(successful=True, state=DeviceState.OFF)

        control.api_factory = API
        self.assertEqual((await control.refresh(self.uid))["state"], "off")
        self.assertEqual(attempts, [original, "192.168.1.88"])

    async def test_discovery_recovers_from_non_socket_failure(self):
        bridge = SimpleNamespace(start=AsyncMock(side_effect=[RuntimeError(), None]), stop=AsyncMock())
        self.control.bridge = bridge
        task = asyncio.create_task(self.control.listen())
        try:
            for _ in range(150):
                if self.control.discovery == "listening":
                    break
                await asyncio.sleep(0.01)
            self.assertEqual(self.control.discovery, "listening")
            self.assertEqual(self.control.discovery_restarts, 1)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(bridge.stop.await_count, 2)

    async def test_protocol_update_packet_only_sends_native_mutable_fields(self):
        api = DeviceApi(DeviceType.POWER_PLUG, "192.168.1.20", "abcd", "00000000")
        record = slot(10, mask=2, extra=b"test")
        send = AsyncMock(return_value=b"ok")
        with (
            patch.object(
                api,
                "_login",
                AsyncMock(return_value=("00000000", SimpleNamespace(successful=True, session_id="00000000"))),
            ),
            patch.object(api, "_send_packet", send),
        ):
            await api.update_schedule(record)
        self.assertTrue(send.await_args.args[1].endswith("00070c00" + record[:12].hex()))

    def test_weekly_overnight_and_daylight_saving_gap(self):
        self.assertRaises(DeviceError, local_clock_stamp, date(2026, 3, 27), "02:15")
        now = datetime(2026, 11, 30, 0, 15, tzinfo=ISRAEL)
        row = schedule_view(slot(1, "22:00", "01:00", mask=128, enabled=True))
        upcoming = next_schedule([row], now)
        self.assertEqual(upcoming["action"], "off")
        self.assertEqual(datetime.fromtimestamp(upcoming["at"], ISRAEL).strftime("%a %H:%M"), "Mon 01:00")


class StoreTests(unittest.TestCase):
    def test_application_writes_roll_back_with_outer_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "store.db")
            try:
                with self.assertRaisesRegex(RuntimeError, "rollback"), store.transaction():
                    store.remember("test", "Device", "model")
                    event = store.begin("test", "off")
                    store.finish(event, "verified")
                    self.assertEqual(store.history()[0]["result"], "verified")
                    raise RuntimeError("rollback")
                self.assertEqual(store.devices(), [])
                self.assertEqual(store.history(), [])
            finally:
                store.db.close()

    def test_pending_operation_remains_visible_after_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "test.sqlite3"
            store = Store(path)
            store.remember("abc", "Plug", "Power Plug")
            event = store.begin("abc", "off")
            store.db.close()
            reopened = Store(path)
            try:
                self.assertEqual(reopened.history(alerts=True)[0]["id"], event)
                self.assertTrue(reopened.acknowledge(event))
                self.assertEqual(reopened.history(alerts=True), [])
                self.assertEqual(reopened.history()[0]["result"], "unverified")
            finally:
                reopened.db.close()


class ApiTests(unittest.TestCase):
    def test_origin_checks_strict_inputs_and_lan_secrets(self):
        origin = "http://127.0.0.1:38735"
        legit = {"Origin": origin, "X-Switcher-Client": "web"}
        with tempfile.TemporaryDirectory() as folder:
            app = create_app(
                Path(folder) / "test.sqlite3",
                control_factory=lambda store, token: Control(store, token, bridge_factory=SilentBridge),
                web_directory=Path(os.environ.get("HOMEHUB_TEST_WEB", WEB)),
            )
            with TestClient(app, base_url=origin) as client:
                page = client.get("/")
                self.assertEqual(page.status_code, 200)
                script = re.search(r'src="\./(assets/[^"]+\.js)"', page.text)
                self.assertIsNotNone(script)
                self.assertEqual(client.get("/" + script[1]).status_code, 200)
                response = client.get("/api/devices")
                self.assertNotIn("test-private-key", response.text)
                self.assertNotIn("192.168.1.20", response.text)
                self.assertNotIn("fake-id", response.text)
                uid = response.json()["devices"][0]["id"]
                energy_url = f"/api/devices/{uid}/energy"
                self.assertEqual(len(client.get(energy_url).json()["series"]), 24)
                self.assertEqual(len(client.get(energy_url + "?period=week").json()["series"]), 7)
                self.assertEqual(len(client.get(energy_url + "?period=month").json()["series"]), 30)
                self.assertEqual(client.get(energy_url + "?period=custom").status_code, 422)
                today = client.get(energy_url).json()["today"]
                self.assertEqual(
                    len(client.get(energy_url + f"?period=custom&start={today}&end={today}").json()["series"]), 1
                )
                self.assertEqual(
                    client.get(energy_url + "?period=custom&start=2000-01-01&end=2000-01-02").status_code, 422
                )
                self.assertEqual(client.get("/api/devices/" + "0" * 24 + "/energy").status_code, 404)
                route = f"/api/devices/{uid}/power"
                self.assertEqual(client.get("/api/devices", headers={"Host": "example.com:38735"}).status_code, 403)
                self.assertEqual(client.post(route, json={"on": True}).status_code, 403)
                self.assertEqual(
                    client.post(
                        route, json={"on": True}, headers={**legit, "Origin": "https://example.com"}
                    ).status_code,
                    403,
                )
                self.assertEqual(client.post(route, json={"on": "false"}, headers=legit).status_code, 422)
                self.assertEqual(client.post(route, json={"on": False, "minutes": 3}, headers=legit).status_code, 422)
                missing = "/api/devices/" + "0" * 24 + "/power"
                for refused, status in (
                    (client.post(route, json={"on": True}), 403),
                    (client.post(route, json={"on": "false"}, headers=legit), 422),
                    (client.post(missing, json={"on": True}, headers=legit), 409),
                ):
                    self.assertEqual(refused.status_code, status)
                    self.assertEqual(refused.headers.get("x-homehub-dispatch"), "none")
                saved = client.patch(
                    f"/api/devices/{uid}/preferences",
                    headers=legit,
                    json={"alias": "מטבח", "room": "", "favorite": True},
                )
                self.assertEqual(saved.status_code, 200)
                self.assertEqual(client.get("/api/devices").json()["devices"][0]["alias"], "מטבח")
                self.assertEqual(
                    client.patch(
                        f"/api/devices/{uid}/preferences", headers=legit, json={"favorite": False}
                    ).status_code,
                    200,
                )
                self.assertEqual(client.get("/api/history").json(), {"events": [], "shared": False})
                backup = client.get("/api/backup").json()
                self.assertEqual(backup["devices"][0]["alias"], "מטבח")
                self.assertEqual(client.put("/api/backup", headers=legit, json=backup).json(), {"restored": 1})


if __name__ == "__main__":
    unittest.main()

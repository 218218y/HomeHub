import asyncio
import os
import re
import tempfile
import unittest
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from time import monotonic, time
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

import lan
from control import Controller
from library import Library
from local_home.household_schedules import HouseholdSchedules
from local_home.scheduler import Scheduler, next_run
from models import OFF, Action, Schedule, actions_conflict, schedule_definition
from run import STATIC, create_app
from store import Store

ORIGIN = "http://127.0.0.1:38734"
API = "/api/lighting"
HEADERS = {"Origin": ORIGIN, "X-Lighting-Client": "web"}
ID = "0x0000000000000001"
DEVICE = {
    "id": ID,
    "ip": "192.168.1.10",
    "commands": ["set_power", "bg_set_power", "set_bright", "cron_add", "cron_get", "cron_del"],
}
INITIAL = {"power": "on", "main_power": "on", "bright": "50", "bg_power": "on", "bg_bright": "30"}


class StoreTransactionTests(unittest.TestCase):
    def test_application_writes_roll_back_with_outer_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "store.db")
            try:
                with self.assertRaisesRegex(RuntimeError, "rollback"), store.transaction():
                    store.put("devices", "test", {"name": "Device"})
                    store.record("receipt", {"status": "sending"})
                    store.recover()
                    self.assertEqual(store.get("history", "receipt")["status"], "unknown")
                    raise RuntimeError("rollback")
                self.assertEqual(store.all("devices"), {})
                self.assertEqual(store.all("history"), {})
            finally:
                store.db.close()

    def test_shared_and_earlier_schedules_show_only_the_settings_they_change(self):
        nulls = {**dict.fromkeys(Action.model_fields), "main_power": False}
        shared = {
            "name": "Shared",
            "devices": [ID],
            "cadence": "weekly",
            "days": [4],
            "time": "23:00",
            "end": None,
            "at": None,
            "action": {"main_power": False},
            "profile": None,
            "enabled": False,
            "pausedUntil": None,
            "skipUtc": None,
        }
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "store.db")
            try:
                household = HouseholdSchedules(
                    Path(directory),
                    store,
                    None,
                    lambda form, devices: schedule_definition(Schedule(**form), devices[0]),
                )
                record = household.record(shared)
                self.assertEqual(record["form"]["action"], {"main_power": False})
                self.assertEqual(household.definition(record), shared)
                # Written by an earlier version: the form holds every other setting as null.
                earlier = {**record, "form": {**record["form"], "action": nulls}}
                self.assertEqual(household.definition(earlier), shared)
                store.put("schedules", "earlier", earlier)
                view = Library(lambda: store, lambda: None, lambda: DEVICE).schedules()
                self.assertEqual([entry["action"] for entry in view], [{"main_power": False}])
            finally:
                store.db.close()


class Application(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.app = create_app(
            data=Path(directory) / "lighting.sqlite3",
            web_directory=Path(os.environ.get("HOMEHUB_TEST_WEB", STATIC)),
            hardware_guard=nullcontext,
        )

        async def idle(controller, beat):
            beat()
            await asyncio.Future()

        self.enterContext(patch.object(Controller, "loop", idle))
        self.client = self.enterContext(TestClient(self.app, base_url=ORIGIN, headers=HEADERS))
        self.ctl = self.app.state.controller
        self.ctl.device = DEVICE.copy()
        self.ctl.bulb = AsyncMock()
        self.assertEqual(self.client.get("/").status_code, 200)

    def test_serves_the_build_output_used_for_packaging(self):
        page = self.client.get("/")
        script = re.search(r'src="\./(assets/[^"]+\.js)"', page.text)
        self.assertIsNotNone(script)
        self.assertEqual(self.client.get("/" + script[1]).status_code, 200)

    def test_session_and_websocket_after_service_restart(self):
        old_cookie = self.client.cookies.get("yeelight_diagnostics")
        with self.client.websocket_connect("ws://127.0.0.1:38734/api/events") as ws:
            self.assertEqual(ws.receive_json()["health"]["components"]["scheduler"]["state"], "running")
        self.client.cookies.clear()
        self.client.cookies.set("yeelight_diagnostics", old_cookie + "-old")
        self.assertEqual(self.client.get(API + "/overview").status_code, 401)
        self.client.cookies.clear()
        self.client.get("/")
        self.assertEqual(self.client.get(API + "/overview").status_code, 200)

    def test_a_refusal_before_a_command_says_that_nothing_was_sent(self):
        state = f"{API}/devices/{ID}/state"
        with patch.object(self.ctl, "command", new=AsyncMock(return_value="verified")) as command:
            for refused, status in (
                (self.client.patch(state, json={}), 422),
                (self.client.patch(f"{API}/devices/{ID}/main", json={"ambient_power": True}), 422),
                (self.client.patch(f"{API}/devices/0x1/state", json={"main_power": True}), 404),
                (self.client.patch(state, json={"main_power": True}, headers={"Origin": "http://elsewhere"}), 403),
            ):
                self.assertEqual(refused.status_code, status, refused.text)
                self.assertEqual(refused.headers.get("x-homehub-dispatch"), "none")
            command.assert_not_awaited()
            sent = self.client.patch(state, json={"main_power": True})
            self.assertEqual((sent.status_code, sent.headers.get("x-homehub-dispatch")), (200, None))

    def test_health_degrades_when_scheduler_stops(self):
        self.assertEqual(self.client.get("/health").status_code, 200)
        self.app.state.workers[0].state = "retrying"
        health = self.client.get("/health")
        self.assertEqual(health.status_code, 503)
        self.assertEqual(health.json()["components"]["scheduler"]["state"], "retrying")

    def test_step_uses_fresh_channel_and_one_absolute_write(self):
        path = f"{API}/devices/{ID}/step"
        self.ctl.device = {**DEVICE, "commands": ["get_prop", "bg_set_bright"]}
        self.ctl.send = AsyncMock()
        body = {"channel": "ambient", "field": "brightness", "delta": 10}
        start = {**INITIAL, "bg_flowing": "0", "bg_bright": "95"}
        replies = [start, {**start, "bg_bright": "100"}, {**start, "bg_power": "off"}, start, start]
        with patch.object(self.ctl.transport, "read", AsyncMock(side_effect=replies)):
            self.assertEqual(self.client.post(path, json=body).json()["status"], "verified")
            self.ctl.send.assert_awaited_once_with("bg_set_bright", [100, "sudden", 0])
            self.assertEqual(self.client.post(path, json=body).status_code, 409)
            self.assertEqual(self.client.post(path, json=body).json()["status"], "unverified")
            self.assertEqual(self.ctl.send.await_count, 2)

    def test_light_flow_checks_channel_state_and_confirms(self):
        path = f"{API}/devices/{ID}/flow"
        self.ctl.device = {**DEVICE, "commands": ["get_prop", "bg_start_cf", "bg_stop_cf"]}
        self.ctl.send = AsyncMock()
        request = {"channel": "ambient", "effect": "sunset", "minutes": 30}
        values = [{**INITIAL, "bg_flowing": s} for s in ["0", "1", "1", "1", "0"]]
        with patch.object(self.ctl.transport, "read", AsyncMock(side_effect=values)):
            self.assertEqual(self.client.post(path, json=request).json()["status"], "verified")
            command, params = self.ctl.send.await_args.args
            self.assertEqual(command, "bg_start_cf")
            self.assertEqual(params[:2], [31, 2])
            self.assertEqual(self.client.post(path, json=request).status_code, 409)
            self.ctl.send.assert_awaited_once()
            self.assertEqual(self.client.post(path, json={**request, "effect": "stop"}).json()["status"], "verified")
            self.ctl.send.assert_awaited_with("bg_stop_cf", [])
            self.assertEqual(self.client.post(path, json={**request, "minutes": 60}).status_code, 422)

    def test_power_off_timer_requires_matching_duration_and_confirmed_removal(self):
        path = f"{API}/devices/{ID}/timer"
        self.ctl.send = AsyncMock()
        with patch.object(
            lan,
            "command",
            AsyncMock(
                side_effect=[
                    [{"type": 0, "delay": 19}],
                    [{"type": 0, "delay": 10}],
                    [{"type": 0, "delay": 9}],
                    [],
                ]
            ),
        ):
            self.assertTrue(self.client.post(path, json={"minutes": 20}).json()["verified"])
            self.assertFalse(self.client.post(path, json={"minutes": 20}).json()["verified"])
            self.assertFalse(self.client.post(path, json={"minutes": None}).json()["verified"])
            self.assertTrue(self.client.post(path, json={"minutes": None}).json()["verified"])

    def test_profile_reference_and_failed_backup_preserve_data(self):
        profile = {"name": "Evening", "action": OFF}
        saved = self.client.post(API + "/profiles", json=profile)
        self.assertEqual(saved.status_code, 201)
        identity = saved.json()["id"]
        self.assertEqual(
            self.client.patch(API + "/profiles/" + identity, json={**profile, "favorite": True}).status_code, 200
        )
        spec = {"name": "Friday", "kind": "weekly", "profile": identity, "time": "18:00", "days": [4]}
        self.assertEqual(self.client.post(API + "/schedules", json=spec).status_code, 201)
        self.assertEqual(self.client.delete(API + "/profiles/" + identity).status_code, 409)
        backup = self.client.get(API + "/backup").json()
        bad = {**backup, "schedules": {"id": {**spec, "profile": "missing"}}}
        self.assertEqual(self.client.post(API + "/backup", json=bad).status_code, 422)
        self.assertEqual(self.client.get(API + "/backup").json(), backup)

    def test_a_schedule_names_only_the_settings_it_changes(self):
        spec = {"name": "Night", "kind": "weekly", "action": {"main_power": False}, "time": "23:00", "days": [4]}
        saved = self.client.post(API + "/schedules", json=spec)
        self.assertEqual(saved.status_code, 201)
        self.assertEqual(saved.json()["action"], {"main_power": False})
        listed = self.client.get(API + "/overview").json()["schedules"]
        self.assertEqual([entry["action"] for entry in listed], [{"main_power": False}])

    def test_countdown_iso_keeps_second_fold(self):
        at = datetime(2026, 10, 24, 23, 30, tzinfo=UTC)
        spec = Schedule(name="Countdown", kind="once", action=OFF, at=at).model_dump(mode="json")
        occurrence = next_run(spec, at.timestamp() - 60)
        self.assertEqual(occurrence[0], at.timestamp())

    def test_preview_restores_after_echo_but_leaves_external_change(self):
        state = INITIAL.copy()
        self.ctl.online = True

        async def read(bulb):
            return state.copy()

        async def send(method, params):
            self.assertEqual(method, "set_bright")
            state["bright"] = str(params[0])

        self.ctl.send = send
        with patch.object(lan, "read", read):
            preview = self.client.post(API + "/preview", json={"main_brightness": 75}).json()
            self.assertEqual(preview["status"], "verified")
            self.client.portal.call(self.ctl.push, {"bright": "75"})
            self.assertEqual(self.client.delete(API + "/preview/" + preview["token"]).json()["status"], "verified")
            self.assertEqual(state["bright"], "50")
            preview = self.client.post(API + "/preview", json={"main_brightness": 75}).json()
            state["bright"] = "62"
            self.assertEqual(self.client.delete(API + "/preview/" + preview["token"]).json()["status"], "superseded")
            self.assertEqual(state["bright"], "62")

    def test_preview_does_not_restore_unrelated_change_during_dispatch(self):
        state = INITIAL.copy()

        async def read(bulb):
            return state.copy()

        async def send(method, params):
            state["bright"] = str(params[0])
            state["bg_bright"] = "18"

        self.ctl.send = send
        with patch.object(lan, "read", read):
            result = self.client.post(API + "/preview", json={"main_brightness": 75}).json()
        self.assertEqual(result, {"status": "superseded"})
        self.assertEqual(state["bg_bright"], "18")

    def test_main_power_readback_accepts_native_ambient_follow(self):
        state = INITIAL.copy()

        async def read(bulb):
            return state.copy()

        async def send(method, params):
            self.assertEqual(method, "set_power")
            state.update(main_power=params[0], bg_power=params[0], power=params[0])

        self.ctl.send = send
        with patch.object(lan, "read", read):
            for target in (False, True):
                response = self.client.patch(f"{API}/devices/{ID}/main", json={"main_power": target})
                self.assertEqual(response.status_code, 200)
                result = response.json()
                self.assertEqual(result["status"], "verified")
                self.assertEqual(result["verified_fields"], ["main_power"])
                self.assertEqual(result["unverified_fields"], [])
                self.assertIs(result["state"]["main_power"], target)
                self.assertIs(result["state"]["ambient_power"], target)

            result = self.client.patch(
                f"{API}/devices/{ID}/state", json={"main_power": False, "ambient_power": True}
            ).json()
            self.assertEqual(result["status"], "partial")
            self.assertEqual(result["unverified_fields"], ["ambient_power"])


class Execution(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(Path(directory) / "data.sqlite3")
        self.addCleanup(self.store.db.close)
        self.ctl = Controller(self.store)
        self.ctl.device = DEVICE.copy()
        self.ctl.bulb = object()

    async def test_preflight_budget_refuses_entire_profile_before_write(self):
        self.ctl.calls.extend([monotonic()] * 42)
        self.ctl.send = AsyncMock()
        with patch.object(lan, "read", AsyncMock(return_value=INITIAL)):
            status = await self.ctl.command(ID, OFF)
        self.assertEqual(status, "busy")
        self.ctl.send.assert_not_awaited()

    async def test_partial_profile_reports_only_confirmed_fields(self):
        self.ctl.send = AsyncMock(side_effect=[None, OSError("lost response")])
        states = [INITIAL, {**INITIAL, "main_power": "off"}]
        reports = []
        with patch.object(lan, "read", AsyncMock(side_effect=states)):
            outcome = await self.ctl.command(ID, OFF, report=reports.append)
        self.assertEqual(outcome, "partial")
        self.assertTrue(reports[0]({"main_power": False}))
        self.assertFalse(reports[0]({"ambient_power": False}))

    async def test_claimed_profile_is_frozen_until_next_occurrence(self):
        now = time()
        at = datetime.fromtimestamp(now - 1, UTC).isoformat()
        rule = {
            "name": "Evening",
            "kind": "once",
            "at": at,
            "enabled": True,
            "paused_until": None,
            "devices": [ID],
            "revision": "1",
            "cursor": now - 20,
            "action": {"profile": "evening"},
        }
        with self.store.transaction():
            self.store.put("schedules", "rule", rule)
            self.store.put("profiles", "evening", {"action": OFF})
        engine = Scheduler(
            self.store,
            self.ctl,
            actions_conflict,
            is_shutdown=lambda action: False,
            resolve_action=self.ctl.resolve_action,
        )
        self.ctl.command = AsyncMock(return_value="verified")
        engine.tick(now)
        with self.store.transaction():
            self.store.put("profiles", "evening", {"action": {"main_power": True}})
        await asyncio.gather(*engine.active)
        self.ctl.command.assert_awaited_once()
        self.assertEqual(self.ctl.command.await_args.args, (ID, OFF))

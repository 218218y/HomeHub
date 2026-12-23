import asyncio
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from time import time
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from backend import lan, scheduler
from backend.app import create_app
from backend.controller import Controller
from backend.ewpe import protocol
from backend.models import Schedule
from backend.store import Store

DEVICE = "123456789abc"
ORIGIN = "http://127.0.0.1:38733"
HEADERS = {"Origin": ORIGIN, "X-Climate-Client": "web"}


def rule(**overrides):
    return scheduler.normalize(
        Schedule(
            **{
                "name": "משרד",
                "kind": "weekly",
                "action": {"power": True},
                "time": "08:00",
                "devices": [DEVICE],
                "days": [6],
                **overrides,
            }
        )
    )


def saved(item, cursor):
    return {**item, "cursor": cursor, "revision": "1", "skip": None}


class StoreTransactionTests(unittest.TestCase):
    def test_application_writes_roll_back_with_outer_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "store.db")
            try:
                with self.assertRaisesRegex(RuntimeError, "rollback"), store.transaction():
                    store.put("devices", "test", {"name": "Device"})
                    store.record("receipt", {"time": 1, "status": "sending"})
                    store.recover()
                    self.assertEqual(store.receipts()[0]["status"], "unknown")
                    raise RuntimeError("rollback")
                self.assertEqual(store.all("devices"), {})
                self.assertEqual(store.receipts(), [])
            finally:
                store.db.close()


class TimeRules(unittest.TestCase):
    def test_spring_gap_and_fall_fold(self):
        self.assertIsNone(scheduler.wall_time(datetime(2026, 3, 27, 2, 30)))
        first = scheduler.wall_time(datetime(2026, 10, 25, 1, 30))
        first_utc = datetime.fromtimestamp(first, UTC)
        self.assertEqual(first_utc.isoformat(), "2026-10-24T22:30:00+00:00")
        later = scheduler.next_run(rule(days=[6], time="01:30"), first)
        self.assertGreater(later[0] - first, 6 * 86400)

    def test_cross_midnight_and_conflict(self):
        opening = rule(kind="range", time="23:00", end="01:15")
        sunday = scheduler.wall_time(datetime(2026, 11, 29, 23))
        next_time, action = scheduler.next_run(opening, sunday)
        self.assertEqual(datetime.fromtimestamp(next_time, scheduler.ZONE).isoformat(), "2026-11-30T01:15:00+02:00")
        self.assertEqual(action, {"power": 0})
        self.assertTrue(scheduler.conflicting(opening, rule(days=[0], time="01:15")))
        self.assertFalse(scheduler.conflicting(opening, rule(days=[6], time="01:15")))

    def test_absolute_countdown_in_repeated_hour(self):
        at = datetime(2026, 10, 24, 23, 30, tzinfo=UTC)
        run = scheduler.next_run(rule(kind="once", at=at), at.timestamp() - 30)
        self.assertEqual(run[0], at.timestamp())


class CommandResultTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_failure_after_dispatch_is_reported_as_unknown_and_not_as_a_refusal(self):
        with tempfile.TemporaryDirectory() as folder:
            store = Store(Path(folder) / "store.db")
            try:
                controller = Controller(store)
                with (
                    patch.object(Controller, "command", new=AsyncMock(side_effect=ValueError("after the write"))),
                    self.assertLogs("backend.controller", "ERROR"),
                ):
                    result = await controller.manual(DEVICE, {"power": 1})
                self.assertEqual(result["status"], "unknown")
                self.assertEqual(result["outcome"], {"state": "uncertain", "code": "unknown", "retryable": False})
                self.assertEqual([receipt["status"] for receipt in store.receipts()], ["unknown"])
            finally:
                store.db.close()

    async def test_an_invalid_command_is_refused_before_it_is_recorded(self):
        with tempfile.TemporaryDirectory() as folder:
            store = Store(Path(folder) / "store.db")
            try:
                with self.assertRaises(ValueError):
                    await Controller(store).manual(DEVICE, {"power": 7})
                self.assertEqual(store.receipts(), [])
            finally:
                store.db.close()


class AddressChangeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(Path(directory) / "store.db")
        self.addCleanup(self.store.db.close)
        self.controller = Controller(self.store)
        self.entry = {
            "name": "סלון",
            "area": "קומה א",
            "favorite": True,
            "ip": "192.168.1.20",
            "version": 2,
            "firmware": "",
            "model": "",
            "hidden": False,
        }
        with self.store.transaction():
            self.store.put("devices", DEVICE, self.entry)
        self.stale = object()
        self.controller.sessions[DEVICE] = self.stale
        self.controller.poll_after[DEVICE] = float("inf")
        self.polled = []

        async def poll(id):
            self.polled.append((id, self.store.get("devices", id)["ip"], id in self.controller.sessions))

        self.enterContext(patch.object(self.controller, "poll", poll))

    async def scan_at(self, address):
        reply = {DEVICE: {"address": address, "_version": 2}}
        with patch("backend.lan.discover", AsyncMock(return_value=reply)):
            return await self.controller.scan()

    async def test_a_new_address_replaces_the_session_and_is_polled_at_once(self):
        self.assertEqual((await self.scan_at("192.168.1.57"))["count"], 1)
        self.assertEqual(self.store.get("devices", DEVICE), {**self.entry, "ip": "192.168.1.57"})
        self.assertEqual(self.polled, [(DEVICE, "192.168.1.57", False)])

    async def test_an_unchanged_address_keeps_the_session_and_its_backoff(self):
        await self.scan_at("192.168.1.20")
        self.assertIs(self.controller.sessions[DEVICE], self.stale)
        self.assertEqual(self.polled, [])

    async def test_a_hidden_device_is_not_restored_by_a_broadcast(self):
        hidden = {**self.entry, "hidden": True}
        with self.store.transaction():
            self.store.put("devices", DEVICE, hidden)
        self.assertEqual((await self.scan_at("192.168.1.57"))["count"], 0)
        self.assertEqual(self.store.get("devices", DEVICE), hidden)


class ProtocolTests(unittest.TestCase):
    def test_both_encryption_versions(self):
        packet = {"t": "status", "cols": ["Pow", "SetTem"]}
        self.assertEqual(protocol.decrypt(protocol.encrypt(packet)), packet)
        ciphertext, tag = protocol.encrypt_v2(packet)
        self.assertEqual(protocol.decrypt_v2(ciphertext, tag), packet)


class Execution(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "db.sqlite"
        self.store = Store(self.path)
        self.controller = Controller(self.store)
        self.engine = scheduler.Scheduler(self.store, self.controller)
        self.command = AsyncMock(return_value="verified")
        self.controller.command = self.command

    async def asyncTearDown(self):
        self.store.db.close()
        self.temp.cleanup()

    def insert(self, id, item):
        with self.store.transaction():
            self.store.put("schedules", id, item)

    async def test_claim_once_and_survive_restart(self):
        now = time()
        moment = now - 2
        item = rule(kind="once", at=datetime.fromtimestamp(moment, UTC))
        self.insert("schedule", saved(item, moment - 60))
        self.engine.tick(now)
        await asyncio.gather(*self.engine.active)
        reopened = Store(self.path)
        try:
            scheduler.Scheduler(reopened, self.controller).tick(now + 1)
            self.assertEqual(self.command.await_count, 1)
            self.assertEqual(reopened.receipts()[0]["status"], "verified")
        finally:
            reopened.db.close()

    async def test_expired_power_on_and_skip(self):
        now = time()
        old = rule(kind="once", at=datetime.fromtimestamp(now - 1800, UTC))
        skipped = rule(kind="once", at=datetime.fromtimestamp(now - 1, UTC))
        self.insert("expired", saved(old, now - 1900))
        self.insert("skipped", {**saved(skipped, now - 5), "skip": scheduler.next_run(skipped, now - 5)[0]})
        self.engine.tick(now)
        self.assertFalse(self.engine.active)
        self.assertEqual({r["status"] for r in self.store.receipts()}, {"missed", "skipped"})

    async def test_pause_cancels_claim_before_dispatch(self):
        now = time()
        item = rule(kind="once", at=datetime.fromtimestamp(now - 1, UTC))
        self.insert("pause", saved(item, now - 10))
        self.engine.tick(now)
        self.insert("pause", {**saved(item, now), "enabled": False, "revision": "2"})
        await asyncio.gather(*self.engine.active)
        self.command.assert_not_called()

    async def test_read_after_write_with_fake_device(self):
        with self.store.transaction():
            self.store.put("devices", DEVICE, {"id": DEVICE, "name": "משרד", "ip": "192.168.1.12", "version": 2})
        fake = AsyncMock()
        fake.version = 2
        fake.read.side_effect = [{"Pow": 0, "SetTem": 25, "Mod": 1}, {"Pow": 1, "SetTem": 23, "Mod": 1}]
        with patch.object(lan.Session, "connect", return_value=fake):
            result = await Controller(self.store).command(DEVICE, {"power": 1, "temperature": 23})
        self.assertEqual(result, "verified")
        fake.write.assert_awaited_once_with({"Pow": 1, "SetTem": 23})
        cached = Controller(self.store).device(DEVICE)
        self.assertFalse(cached["online"])
        self.assertEqual(cached["state"]["temperature"], 23)

    async def test_clean_start_requires_settled_readback(self):
        with self.store.transaction():
            self.store.put("devices", DEVICE, {"name": "משרד", "ip": "192.168.1.12", "version": 2})
        base = {"Pow": 0, "SetTem": 25, "Mod": 1}
        for settled, expected in ((0, "clean_reverted"), (1, "verified")):
            with self.subTest(settled=settled):
                fake = AsyncMock()
                fake.version = 2
                fake.read.side_effect = [{**base, "AutoClean": value} for value in (0, 1, settled)]
                with (
                    patch.object(lan.Session, "connect", return_value=fake),
                    patch("backend.controller.CLEAN_CONFIRM_DELAY", 0),
                ):
                    controller = Controller(self.store)
                    result = await controller.command(DEVICE, {"clean": 1})
                self.assertEqual(result, expected)
                self.assertEqual(controller.device(DEVICE)["state"]["clean"], settled)
                fake.write.assert_awaited_once_with({"AutoClean": 1})


class ApiTests(unittest.TestCase):
    def test_shortcut_frame_policy_uses_actual_request_and_restricts_embedding(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict("os.environ", {"HOMEHUB_HOME_PORT": "38888"}):
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733)
            headers = {"Sec-Fetch-Site": "same-site", "Sec-Fetch-Dest": "iframe"}
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                TestClient(app, base_url=ORIGIN) as client,
            ):
                allowed = client.get("/?homeShortcut=a%3Ab", headers=headers)
                self.assertEqual(allowed.status_code, 200)
                self.assertIn("frame-ancestors http://127.0.0.1:38888", allowed.headers["Content-Security-Policy"])
                self.assertNotIn("X-Frame-Options", allowed.headers)
                for path, request_headers in [
                    ("/", headers),
                    ("/?homeShortcut=a&homeShortcut=b", headers),
                    ("/?homeShortcut=../api", headers),
                    ("/?homeShortcut=a", {}),
                    ("/?homeShortcut=a", {**headers, "Sec-Fetch-Site": "cross-site"}),
                    ("/?homeShortcut=a", {**headers, "Sec-Fetch-Dest": "document"}),
                    ("/api/devices?homeShortcut=a", headers),
                ]:
                    with self.subTest(path=path, headers=request_headers):
                        denied = client.get(path, headers=request_headers)
                        self.assertIn("frame-ancestors 'none'", denied.headers["Content-Security-Policy"])
                        self.assertEqual(denied.headers["X-Frame-Options"], "DENY")
                redirect = client.get("/home", follow_redirects=False)
                self.assertEqual(redirect.status_code, 302)
                self.assertEqual(redirect.headers["Location"], "http://127.0.0.1:38888/")

    def test_a_group_that_changed_after_it_was_shown_is_not_executed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733)
            device_id = "001122334455"
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                patch.object(Controller, "device", return_value={"capabilities": ["power", "temperature"]}),
                patch.object(Controller, "devices", return_value=[]),
                patch.object(
                    Controller, "manual", new=AsyncMock(return_value={"device": device_id, "status": "verified"})
                ) as manual,
                TestClient(app, base_url=ORIGIN) as client,
            ):
                client.get("/")
                headers = {**HEADERS}
                saved = client.post(
                    "/api/groups", json={"name": "Evening", "actions": {device_id: {"power": 1}}}, headers=headers
                )
                self.assertEqual(saved.status_code, 200, saved.text)
                path = f"/api/groups/{saved.json()['id']}"
                shown = client.get("/api/groups", headers=headers).json()[0]["revision"]
                run = client.post(path + "/execute", params={"revision": shown}, headers=headers)
                self.assertEqual(run.status_code, 200, run.text)
                manual.assert_awaited_once_with(device_id, {"power": 1})

                renamed = client.patch(
                    path, json={"name": "Night", "actions": {device_id: {"power": 1}}}, headers=headers
                )
                self.assertEqual(renamed.status_code, 200)
                self.assertEqual(client.get("/api/groups", headers=headers).json()[0]["revision"], shown)

                client.patch(path, json={"name": "Night", "actions": {device_id: {"power": 0}}}, headers=headers)
                manual.reset_mock()
                stale = client.post(path + "/execute", params={"revision": shown}, json=[device_id], headers=headers)
                self.assertEqual(stale.status_code, 409)
                manual.assert_not_awaited()

                exported = client.get("/api/backup", headers=headers).json()
                self.assertEqual(exported["groups"], [{"name": "Night", "actions": {device_id: {"power": 0}}}])

    def test_only_a_refusal_made_before_any_command_says_nothing_was_sent(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733, api_key="fixture-key")
            device_id = "001122334455"
            known = {"capabilities": ["power", "temperature"]}
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                patch.object(Controller, "device", side_effect=lambda id: known if id == device_id else None),
                patch.object(Controller, "devices", return_value=[]),
                patch.object(
                    Controller, "manual", new=AsyncMock(return_value={"device": device_id, "status": "verified"})
                ) as manual,
                TestClient(app, base_url=ORIGIN, raise_server_exceptions=False) as client,
            ):
                state = f"/api/devices/{device_id}/state"

                def marked(response, status):
                    self.assertEqual(response.status_code, status, response.text)
                    self.assertEqual(response.headers.get("x-homehub-dispatch"), "none")

                marked(client.patch(state, json={"power": 1}), 401)
                client.get("/")
                marked(
                    client.patch(state, json={"power": 1}, headers={**HEADERS, "Origin": "https://example.org"}), 403
                )
                marked(client.patch(state, content=b" " * (512 * 1024 + 1), headers=HEADERS), 413)
                marked(client.patch(state, json={"power": 7}, headers=HEADERS), 422)
                marked(client.patch(state, json={"power": 0, "temperature": 24}, headers=HEADERS), 422)
                marked(client.patch("/api/devices/66778899aabb/state", json={"power": 1}, headers=HEADERS), 404)
                marked(client.post("/api/groups/missing/execute", headers=HEADERS), 404)
                manual.assert_not_awaited()

                done = client.patch(state, json={"power": 1}, headers=HEADERS)
                self.assertEqual(done.status_code, 200, done.text)
                self.assertNotIn("x-homehub-dispatch", done.headers)
                # A ValueError from anywhere else says nothing about what was already sent.
                manual.side_effect = ValueError("raised while a command was running")
                late = client.patch(state, json={"power": 1}, headers=HEADERS)
                self.assertEqual(late.status_code, 422, late.text)
                self.assertNotIn("x-homehub-dispatch", late.headers)

    def test_a_page_runs_only_the_scene_it_displayed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733, api_key="fixture-key")
            device_id = "001122334455"
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                patch.object(Controller, "device", return_value={"capabilities": ["power"]}),
                patch.object(Controller, "devices", return_value=[]),
                patch.object(
                    Controller, "manual", new=AsyncMock(return_value={"device": device_id, "status": "verified"})
                ) as manual,
                TestClient(app, base_url=ORIGIN) as client,
            ):
                client.get("/")
                saved = client.post(
                    "/api/groups", headers=HEADERS, json={"name": "Evening", "actions": {device_id: {"power": 1}}}
                )
                path = f"/api/groups/{saved.json()['id']}/execute"

                unnamed = client.post(path, headers=HEADERS)
                self.assertEqual(unnamed.status_code, 409, unnamed.text)
                self.assertEqual(unnamed.headers.get("x-homehub-dispatch"), "none")
                manual.assert_not_awaited()

                # A local script has no displayed copy to be stale.
                script = client.post(path, headers={"Authorization": "Bearer fixture-key"})
                self.assertEqual(script.status_code, 200, script.text)
                manual.assert_awaited_once_with(device_id, {"power": 1})

    def test_a_scene_with_one_invalid_action_commands_no_device(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733)
            valid, invalid = "001122334455", "66778899aabb"
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                patch.object(Controller, "device", return_value={"capabilities": ["power", "temperature"]}),
                patch.object(Controller, "devices", return_value=[]),
                patch.object(
                    Controller, "manual", new=AsyncMock(return_value={"device": valid, "status": "verified"})
                ) as manual,
                TestClient(app, base_url=ORIGIN) as client,
            ):
                client.get("/")
                saved = client.post(
                    "/api/groups",
                    headers=HEADERS,
                    json={"name": "Evening", "actions": {valid: {"power": 1}, invalid: {"power": 0}}},
                )
                self.assertEqual(saved.status_code, 200, saved.text)

                def reject_one(action):
                    if action == {"power": 0}:
                        raise ValueError("saved action is no longer supported")

                with patch("backend.group_service.validate_action", side_effect=reject_one):
                    shown = client.get("/api/groups", headers=HEADERS).json()[0]["revision"]
                    refused = client.post(
                        f"/api/groups/{saved.json()['id']}/execute", params={"revision": shown}, headers=HEADERS
                    )
                self.assertEqual(refused.status_code, 422, refused.text)
                manual.assert_not_awaited()

    def test_local_auth_and_schedule_backup_roundtrip(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733)
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                TestClient(app, base_url=ORIGIN) as client,
            ):
                self.assertEqual(client.get("/api/devices").status_code, 401)
                self.assertEqual(client.get("/", headers={"Host": "another.local"}).status_code, 403)
                self.assertEqual(client.get("/").status_code, 200)
                self.assertEqual(
                    client.post(
                        "/api/discovery", json={}, headers={**HEADERS, "Origin": "https://example.org"}
                    ).status_code,
                    403,
                )
                backup = {
                    "version": 1,
                    "display": {},
                    "devices": {DEVICE: {"name": "משרד"}},
                    "schedules": [rule()],
                    "groups": [],
                }
                self.assertEqual(client.post("/api/backup", json=backup, headers=HEADERS).status_code, 200)
                self.assertEqual(client.get("/api/schedules").json()[0]["source"], "local")
                self.assertTrue(client.get("/api/backup").json()["schedules"])
                with client.websocket_connect("ws://127.0.0.1:38733/api/events", headers=HEADERS) as websocket:
                    self.assertEqual(websocket.receive_json()["schedules"][0]["name"], "משרד")
                conflict = rule(action={"power": 0})
                self.assertEqual(client.post("/api/schedules", json=conflict, headers=HEADERS).status_code, 409)

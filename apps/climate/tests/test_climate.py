import asyncio
import contextlib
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
from backend.timer_sync import TimerSync

DEVICE = "123456789abc"
ORIGIN = "http://127.0.0.1:38733"
HEADERS = {"Origin": ORIGIN, "X-Climate-Client": "web"}


def controller_of(store, directory=Path("a home that shares nothing")):
    return Controller(store, TimerSync(directory, store))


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
                controller = controller_of(store)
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
                    await controller_of(store).manual(DEVICE, {"power": 7})
                self.assertEqual(store.receipts(), [])
            finally:
                store.db.close()


class AddressChangeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(Path(directory) / "store.db")
        self.addCleanup(self.store.db.close)
        self.controller = controller_of(self.store)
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
        self.controller = controller_of(self.store)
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
            result = await controller_of(self.store).command(DEVICE, {"power": 1, "temperature": 23})
        self.assertEqual(result, "verified")
        fake.write.assert_awaited_once_with({"Pow": 1, "SetTem": 23})
        cached = controller_of(self.store).device(DEVICE)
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
                    controller = controller_of(self.store)
                    result = await controller.command(DEVICE, {"clean": 1})
                self.assertEqual(result, expected)
                self.assertEqual(controller.device(DEVICE)["state"]["clean"], settled)
                fake.write.assert_awaited_once_with({"AutoClean": 1})


class FakeUnit:
    """An air conditioner that keeps what is written to it."""

    version = 2

    def __init__(self, **fields):
        self.fields = {"Pow": 0, "Mod": 1, "SetTem": 24, **fields}
        self.writes = []
        self.accepts = True

    async def read(self):
        return dict(self.fields)

    async def write(self, desired):
        self.writes.append(desired)
        if self.accepts:
            self.fields.update(desired)


async def timer_turn(controller):
    """One turn of the loop that carries out the timers."""
    with (
        patch("backend.controller.asyncio.sleep", side_effect=asyncio.CancelledError),
        contextlib.suppress(asyncio.CancelledError),
    ):
        await controller.timer_loop()


class UnitTimerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(Path(directory) / "store.db")
        self.addCleanup(self.store.db.close)
        self.unit = FakeUnit()
        self.enterContext(patch.object(lan.Session, "connect", AsyncMock(side_effect=lambda *_: self.unit)))
        self.controller = controller_of(self.store)
        self.save({"name": "סלון", "area": "", "favorite": False, "ip": "192.168.1.20", "version": 2, "firmware": ""})

    def save(self, patch):
        with self.store.transaction():
            self.store.put("devices", DEVICE, {**(self.store.get("devices", DEVICE) or {}), **patch})

    async def seen(self, **fields):
        """The unit changed by itself or from its remote, and the service read it."""
        self.unit.fields.update(fields)
        self.controller.poll_after[DEVICE] = 0
        await self.controller.poll(DEVICE)

    def off_at(self):
        return self.controller.device(DEVICE)["off_at"]

    def minutes_left(self):
        return round((self.off_at() - time()) / 60)

    async def test_a_timer_turns_on_a_unit_that_is_off_and_ends_its_run(self):
        result = await self.controller.manual_timer(DEVICE, 45)
        self.assertEqual(result["status"], "verified")
        self.assertEqual(self.unit.writes, [{"Pow": 1}])
        self.assertEqual(self.minutes_left(), 45)
        self.assertEqual(self.store.receipts()[0]["action"], {"timer": 45})
        # A restart does not forget it.
        self.controller = controller_of(self.store)
        self.save({"off_at": time() - 1})
        await self.controller.end_run(DEVICE, self.off_at())
        self.assertEqual(self.unit.fields["Pow"], 0)
        self.assertIsNone(self.off_at())
        receipt = max(self.store.receipts(), key=lambda kept: kept["time"])
        self.assertEqual((receipt["name"], receipt["status"]), ("טיימר כיבוי", "verified"))

    async def test_only_a_timer_whose_time_came_turns_off_its_unit(self):
        self.unit.fields["Pow"] = 1
        self.assertEqual(await self.controller.set_timer(DEVICE, 30), "verified")
        with patch.object(self.controller, "end_run", AsyncMock()) as end:
            await timer_turn(self.controller)
            end.assert_not_awaited()
            self.save({"off_at": time() - 1})
            await timer_turn(self.controller)
            end.assert_awaited_once()
            self.save({"hidden": True})
            await timer_turn(self.controller)
            end.assert_awaited_once()

    async def test_a_canceled_timer_leaves_its_unit_on(self):
        self.unit.fields["Pow"] = 1
        await self.controller.set_timer(DEVICE, 30)
        planned = self.off_at()
        self.assertEqual(await self.controller.set_timer(DEVICE, 0), "verified")
        await self.controller.end_run(DEVICE, planned)
        self.assertEqual(self.unit.writes, [])

    async def test_a_unit_that_was_turned_off_and_on_again_is_not_ended_by_the_old_timer(self):
        self.unit.fields["Pow"] = 1
        await self.controller.set_timer(DEVICE, 30)
        planned = self.off_at()
        await self.seen(Pow=0)
        self.assertIsNone(self.off_at())
        await self.seen(Pow=1)
        await self.controller.end_run(DEVICE, planned)
        self.assertEqual(self.unit.writes, [])

    async def test_a_unit_that_does_not_answer_gets_no_timer(self):
        with patch.object(FakeUnit, "read", AsyncMock(side_effect=TimeoutError)):
            self.assertEqual(await self.controller.set_timer(DEVICE, 30), "offline")
        self.assertIsNone(self.off_at())

    async def test_every_turn_on_gets_the_kept_time_whoever_turned_it_on(self):
        self.save({"auto_off": 60})
        await self.seen()
        self.assertIsNone(self.off_at())
        await self.seen(Pow=1)
        await timer_turn(self.controller)
        self.assertEqual(self.minutes_left(), 60)
        # Whoever cancels it or chooses another time is not overruled by a later reading.
        await self.controller.set_timer(DEVICE, 0)
        await self.seen(SetTem=22)
        await timer_turn(self.controller)
        self.assertIsNone(self.off_at())
        await self.controller.set_timer(DEVICE, 20)
        await self.seen(SetTem=23)
        self.assertEqual(self.minutes_left(), 20)
        # The next run starts again with the kept time, also from the page itself.
        await self.seen(Pow=0)
        await self.controller.command(DEVICE, {"power": 1})
        await timer_turn(self.controller)
        self.assertEqual(self.minutes_left(), 60)

    async def test_a_refused_turn_off_is_tried_again_and_told_after_an_hour(self):
        self.unit.fields["Pow"] = 1
        await self.controller.set_timer(DEVICE, 30)
        self.unit.accepts = False
        self.save({"off_at": time() - 60})
        await self.controller.end_run(DEVICE, self.off_at())
        self.assertIsNotNone(self.off_at())
        self.assertGreater(self.controller.timer_after[DEVICE], 0)
        self.assertFalse(self.controller.device(DEVICE)["timer_failed"])
        self.save({"off_at": time() - 61 * 60})
        with self.assertLogs("backend.controller", "WARNING"):
            await self.controller.end_run(DEVICE, self.off_at())
        self.assertIsNone(self.off_at())
        self.assertTrue(self.controller.device(DEVICE)["timer_failed"])
        # The next time the unit is off, the warning has nothing more to tell.
        await self.seen(Pow=0)
        self.assertFalse(self.controller.device(DEVICE)["timer_failed"])


class ApiTests(unittest.TestCase):
    def test_no_page_may_frame_the_application(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict("os.environ", {"HOMEHUB_HOME_PORT": "38888"}):
            root = Path(folder)
            (root / "index.html").write_text("<h1>Climate</h1>")
            app = create_app(root / "test.sqlite", root, 38733)
            with (
                patch.object(lan, "discover", new=AsyncMock(return_value={})),
                TestClient(app, base_url=ORIGIN) as client,
            ):
                for path in ["/", "/?homeShortcut=a", "/api/devices"]:
                    with self.subTest(path=path):
                        page = client.get(path, headers={"Sec-Fetch-Site": "same-site", "Sec-Fetch-Dest": "iframe"})
                        self.assertIn("frame-ancestors 'none'", page.headers["Content-Security-Policy"])
                        self.assertEqual(page.headers["X-Frame-Options"], "DENY")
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
                timers = {"minutes": [90, 20, 20]}
                self.assertEqual(client.put("/api/timers", json=timers, headers=HEADERS).status_code, 200)
                self.assertEqual(client.get("/api/overview").json()["timers"], [20, 90])
                kept = client.get("/api/backup").json()
                kept["devices"][DEVICE]["auto_off"] = 60
                self.assertEqual(client.post("/api/backup", json=kept, headers=HEADERS).status_code, 200)
                self.assertEqual(client.get("/api/backup").json(), kept)
                always = client.put(f"/api/devices/{DEVICE}/auto-off", json={"minutes": 30}, headers=HEADERS)
                self.assertEqual((always.json()["auto_off"], always.json()["off_at"]), (30, None))
                late = client.patch(f"/api/devices/{DEVICE}/timer", json={"minutes": 1441}, headers=HEADERS)
                self.assertEqual(late.status_code, 422)
                with client.websocket_connect("ws://127.0.0.1:38733/api/events", headers=HEADERS) as websocket:
                    self.assertEqual(websocket.receive_json()["schedules"][0]["name"], "משרד")
                conflict = rule(action={"power": 0})
                self.assertEqual(client.post("/api/schedules", json=conflict, headers=HEADERS).status_code, 409)

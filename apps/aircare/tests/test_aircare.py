import json
import tempfile
import unittest
from importlib import import_module
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from application import VERSION
from devices import Devices
from miot import FIELDS, HEADER, HELLO, ConnectionFailure, IdentityMismatch, Session, Wire, local_address
from registry import Vault
from run import create_app, main

SECRET = bytes.fromhex("00112233445566778899aabbccddeeff")
TOKEN_HEX = SECRET.hex()
HOST = "http://127.0.0.1:38738"
HEADERS = {"origin": HOST, "x-aircare-client": "web"}


class LaunchPathsTest(unittest.TestCase):
    def test_registered_build_version_matches_service_version(self):
        registry = Path(__file__).resolve().parents[3] / "config" / "apps.json"
        spec = json.loads(registry.read_text(encoding="utf-8"))["apps"]["aircare"]["build"]
        self.assertEqual(import_module(spec["versionModule"]).VERSION, VERSION)

    def test_explicit_credentials_do_not_follow_production_data(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch("run.create_app") as create,
            patch("run.uvicorn"),
            patch("run.serve_managed", new=lambda _server: None),
            patch("run.asyncio.run"),
        ):
            root = Path(tmp)
            with patch.dict("os.environ", {"LOCALAPPDATA": str(root), "HOMEHUB_DATA": str(root / "installed")}):
                data, vault = root / "sandbox" / "data", root / "sandbox" / "vault"
                main(["--data", str(data), "--credentials", str(vault)])
                self.assertEqual(create.call_args.args[1:], (data / "aircare.sqlite3", vault))
                main(["--data", str(data)])
                self.assertEqual(
                    create.call_args.args[1:], (data / "aircare.sqlite3", root / "installed" / "aircare-credentials")
                )


class Transport:
    def __init__(self):
        self.states = {
            "192.168.1.20": {
                "id": "386af412",
                "model": "zhimi.airp.mb5",
                "power": True,
                "mode": 0,
                "pm25": 8,
                "temperature": 24.0,
                "humidity": 48,
                "filterRemaining": 78,
                "favoriteLevel": 4,
                "favoriteSpeed": 800,
                "fanLevel": 1,
                "manualLevel": 2,
                "sound": True,
            },
            "192.168.1.21": {"id": "786af400", "model": "zhimi.airp.mb5a", "power": False, "pm25": 22},
        }
        self.writes = []
        self.searches = []
        self.apply = True
        self.drop_ack = False

    def locate(self, last_ip, identity):
        # Every purifier answers an unauthenticated hello with its own ID.
        self.searches.append((last_ip, identity))
        return [ip for ip, state in self.states.items() if state["id"] == identity]

    def connect(self, ip, token, expected):
        fake = self

        class Device:
            def __enter__(self):
                if token != SECRET or ip not in fake.states:
                    raise ConnectionFailure()
                self.data = fake.states[ip]
                if expected and expected != self.data["id"]:
                    raise IdentityMismatch()
                return self

            def __exit__(self, *_):
                pass

            def identify(self):
                return self.data["id"], self.data["model"]

            def read(self, fields):
                return {
                    name: self.data[name]
                    for name in fields
                    if name in self.data and FIELDS[name].valid(self.data[name])
                }

            def write(self, field, value):
                fake.writes.append((self.data["id"], field, value))
                if fake.apply:
                    self.data[field] = value
                    # Simulate the reported behavior, not a claim about a
                    # particular firmware's raw sentinel or RPM conversion.
                    if field == "favoriteSpeed":
                        self.data["favoriteLevel"] = 65535
                if fake.drop_ack:
                    raise ConnectionFailure()
                return 0

        return Device()


class WireTests(unittest.TestCase):
    def test_known_frame_rejects_wrong_device_and_checksum(self):
        wire = Wire(SECRET)
        message = {"id": 23456, "method": "miIO.info", "params": []}
        packet = wire.encode(0x12345678, 7200, message)
        self.assertEqual(
            packet.hex(),
            "21310050000000001234567800001c20dc5996fe1160ac9d6ac351c4224b2385da0cdb293203ea508bd57663cedc92645755cf182724e2e0f8b4e13c1d7aee60c2e990000d0bddc146cc85de2099af11",
        )
        self.assertEqual(wire.decode(packet, 0x12345678), message)
        self.assertIsNone(wire.decode(packet, 0x12345679))
        self.assertIsNone(wire.decode(packet[:-1] + bytes([packet[-1] ^ 1]), 0x12345678))
        for address in ("127.0.0.1", "8.8.8.8", "169.254.0.2", "192.168.1.2/24", "router.local"):
            with self.assertRaises(ValueError, msg=address):
                local_address(address)


class LossyPurifier:
    """A purifier behind a socket that loses the first `lost` packets of every question."""

    device = 0x386AF412

    def __init__(self, lost):
        self.lost, self.wire = lost, Wire(SECRET)
        self.requests, self.replies, self.waiting = [], [], lost

    def connect(self, _):
        pass

    def settimeout(self, _):
        pass

    def close(self):
        pass

    def send(self, packet):
        request = None if packet == HELLO else self.wire.decode(packet, self.device)
        if request:
            self.requests.append((request["method"], request["id"]))
        if self.waiting:
            self.waiting -= 1
            return
        self.waiting = self.lost
        if request is None:
            self.replies.append(HEADER.pack(0x2131, 32, 0, self.device, 100) + bytes(16))
            return
        rows = [{**{key: row[key] for key in ("siid", "piid")}, "code": 0, "value": True} for row in request["params"]]
        self.replies.append(self.wire.encode(self.device, 101, {"id": request["id"], "result": rows}))

    def recv(self, _):
        if not self.replies:
            raise TimeoutError()
        return self.replies.pop(0)


class SessionTests(unittest.TestCase):
    def test_a_lost_question_is_asked_again_and_a_write_is_sent_once(self):
        purifier = LossyPurifier(2)
        with patch("miot.socket.socket", return_value=purifier), Session("192.168.1.20", SECRET, "386af412") as session:
            self.assertEqual(session.read(["power"]), {"power": True})
            self.assertEqual({method for method, _ in purifier.requests}, {"get_properties"})
            self.assertEqual(len({number for _, number in purifier.requests}), 3)
            purifier.requests.clear()
            with self.assertRaises(ConnectionFailure):
                session.write("power", True)
            self.assertEqual([method for method, _ in purifier.requests], ["set_properties"])

    def test_a_purifier_that_never_answers_is_a_failure(self):
        with patch("miot.socket.socket", return_value=LossyPurifier(99)), self.assertRaises(ConnectionFailure):
            Session("192.168.1.20", SECRET).__enter__()


class LocalApiTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.folder = Path(self.scratch.name)
        self.web = self.folder / "web"
        self.web.mkdir()
        (self.web / "index.html").write_text("AirCare", encoding="utf8")
        self.transport = Transport()
        self.app = create_app(
            38738,
            self.folder / "store" / "aircare.sqlite3",
            self.folder / "vault",
            web=self.web,
            device_factory=lambda path, vault: Devices(
                path, vault, connection=self.transport.connect, locator=self.transport.locate
            ),
        )
        self.client = self.enterContext(TestClient(self.app, base_url=HOST))

    def enroll(self, ip="192.168.1.20", token=TOKEN_HEX):
        return self.client.post(
            "/api/devices", headers=HEADERS, json={"ip": ip, "token": token, "name": "מטהר", "room": "סלון"}
        )

    def command(self, identity, field, value):
        return self.client.post(
            f"/api/devices/{identity}/command", headers=HEADERS, json={"field": field, "value": value}
        )

    def test_scheduled_settings_use_one_ordered_device_operation(self):
        self.client.get("/")
        identity = self.enroll().json()["id"]
        self.transport.states["192.168.1.20"]["power"] = False
        url = f"/api/devices/{identity}/scheduled-command"
        body = {"power": True, "settings": {"mode": 2, "field": "favoriteLevel", "value": 7}, "budgetMs": 12000}
        result = self.client.post(url, headers=HEADERS, json=body)
        self.assertEqual(result.json()["outcome"]["state"], "verified")
        self.assertEqual(
            self.transport.writes, [(identity, "power", True), (identity, "mode", 2), (identity, "favoriteLevel", 7)]
        )
        self.assertEqual(self.client.post(url, headers=HEADERS, json=body).json()["outcome"]["state"], "verified")
        self.assertEqual(len(self.transport.writes), 3)
        invalid = {**body, "settings": {"mode": 1, "field": "favoriteLevel", "value": 8}}
        missing = "/api/devices/00000001/command"
        for refused, status in (
            (self.client.post(url, headers=HEADERS, json=invalid), 422),
            (self.client.post(missing, headers=HEADERS, json={"field": "power", "value": True}), 404),
            (self.client.post(url, json=body), 403),
        ):
            self.assertEqual(refused.status_code, status)
            self.assertEqual(refused.headers.get("x-homehub-dispatch"), "none")
        self.transport.apply = False
        body["settings"] = {"mode": 3, "field": "fanLevel", "value": 3}
        result = self.client.post(url, headers=HEADERS, json=body)
        self.assertEqual(result.json()["outcome"]["state"], "partial")
        self.assertEqual(self.transport.writes[-1], (identity, "mode", 3))
        self.assertEqual(len(self.transport.writes), 4)

    def test_onboarding_requires_authenticated_transport_and_keeps_two_devices_separate(self):
        self.assertEqual(self.enroll().status_code, 401)
        self.client.get("/")
        rejected = self.enroll(token="secret-that-must-not-be-echoed")
        self.assertEqual(rejected.json(), {"detail": "invalidInput"})
        self.assertEqual(self.enroll(token="f" * 32).status_code, 502)
        first, second = self.enroll(), self.enroll("192.168.1.21")
        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)
        self.assertNotEqual(first.json()["id"], second.json()["id"])
        self.assertEqual(self.enroll().json(), {"detail": "alreadyRegistered"})
        published = self.client.get("/api/devices", headers=HEADERS).json()
        self.assertEqual({item["values"]["pm25"] for item in published["devices"]}, {8, 22})
        self.assertNotIn("credential", json.dumps(published))
        self.assertNotIn(SECRET.hex(), json.dumps(published))
        for path in (self.folder / "vault").glob("*.dpapi"):
            self.assertNotIn(SECRET, path.read_bytes())
            self.assertEqual(Vault(path.parent).get(path.stem), SECRET)
        for path in (self.folder / "store").glob("aircare.sqlite3*"):
            self.assertNotIn(SECRET, path.read_bytes())

    def test_command_is_sent_once_and_lost_ack_can_only_be_resolved_by_readback(self):
        self.client.get("/")
        identity = self.enroll().json()["id"]
        self.transport.drop_ack = True
        self.assertEqual(self.command(identity, "mode", 1).json()["outcome"]["state"], "verified")
        self.assertEqual(len(self.transport.writes), 1)
        self.assertEqual(self.command(identity, "mode", 1).json()["outcome"]["state"], "verified")
        self.assertEqual(len(self.transport.writes), 1)
        self.transport.apply = False
        self.transport.drop_ack = False
        self.assertEqual(self.command(identity, "mode", 2).json()["outcome"]["state"], "uncertain")
        self.assertEqual(len(self.transport.writes), 2)
        self.assertEqual(self.command(identity, "brightness", 255).json()["outcome"]["state"], "rejected")
        self.assertEqual(self.command(identity, "anion", True).json()["outcome"]["state"], "rejected")
        self.assertEqual(len(self.transport.writes), 2)

    def test_reconnect_refuses_wrong_identity_and_removal_revokes_dpapi_grant(self):
        self.client.get("/")
        identity = self.enroll().json()["id"]
        url = f"/api/devices/{identity}"
        body = {"ip": "192.168.1.21", "token": SECRET.hex(), "name": "קריאה", "room": ""}
        self.assertEqual(self.client.patch(url, json=body, headers=HEADERS).status_code, 409)
        self.assertEqual(self.client.delete(url, headers={**HEADERS, "origin": "http://elsewhere"}).status_code, 403)
        self.assertEqual(self.client.delete(url, headers=HEADERS).status_code, 204)
        self.assertEqual(list((self.folder / "vault").glob("*.dpapi")), [])
        self.assertEqual(self.client.get("/api/devices", headers=HEADERS).json()["devices"], [])

    def test_offline_preflight_has_health_and_blocks_enrollment(self):
        app = create_app(38738, self.folder / "isolated.sqlite3", self.folder / "unused", preflight=True, web=self.web)
        with TestClient(app, base_url=HOST) as client:
            health = client.get("/health").json()
            self.assertTrue(health["preflight"])
            self.assertTrue(health["running"])
            self.assertEqual(client.get("/").status_code, 403)
            self.assertFalse((self.folder / "unused").exists())

import asyncio
import base64
import hashlib
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

import httpx
from fastapi.testclient import TestClient

from devices import Devices
from run import create_app
from test_aircare import HEADERS, HOST, SECRET, Transport
from xiaomi_cloud import Account, CloudError, Login, XiaomiCloud, b64, cloud_fields, crypt
from xiaomi_import import XiaomiImport


PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12NgYGBgAAAABQABXvMqOgAAAABJRU5ErkJggg==")
POLL = "https://sgp.lp.account.xiaomi.com/lp/s?fixture=private-challenge"
ID = "386af412"
SECOND = "786af400"
TOKEN = "ServiceTokenFixture"
SECURITY = b64(b"unit-test-account-key")


def device(identity=ID, ip="192.168.1.20", model="zhimi.airp.mb5", token=SECRET.hex(), name="מטהר מהחשבון"):
    return {"did": str(int(identity, 16)), "localip": ip, "model": model, "token": token, "name": name}


class FakeCloud:
    def __init__(self, seconds=120, delay=0):
        self.seconds = seconds
        self.delay = delay
        self.allow = threading.Event()
        self.confirmed = False
        self.rows = [(device(), "סלון", False), (device(SECOND, "192.168.1.21", "zhimi.airp.mb5a", name="מטהר שני"), "חדר", True),
                     (device("ffffff01", "192.168.1.22", "zhimi.airp.mb5a", token="", name="מטהר משותף"), None, True),
                     (device("ffffff02", "192.168.1.23", "test.camera.model"), None, False)]

    async def begin(self):
        return Login(PNG, POLL, self.seconds)

    async def confirm(self, _login):
        if self.delay:
            await asyncio.sleep(self.delay)
            self.allow.set()
        if self.allow.is_set():
            self.confirmed = True
            return Account(123, SECURITY, TOKEN)
        return None

    async def inventory(self, account, region):
        assert account.token == TOKEN and region == "de"
        return self.rows, True


class CloudTests(unittest.IsolatedAsyncioTestCase):
    async def test_upstream_qr_sts_encrypted_rooms_and_pagination(self):
        requested = []

        def handler(request):
            url = request.url
            requested.append((url.host, url.path))
            if url.path == "/longPolling/loginUrl":
                self.assertEqual(url.params["sid"], "xiaomiio")
                return httpx.Response(200, content=b"&&&START&&&" + json.dumps({"timeout": 300, "qr":
                    "https://account.xiaomi.com/pass/qr/login?fixture=qr", "lp": POLL}).encode(),
                    headers={"Set-Cookie": "loginContext=example; Domain=.account.xiaomi.com; Path=/; Secure"})
            if url.path == "/pass/qr/login":
                self.assertIn("loginContext=example", request.headers["cookie"])
                return httpx.Response(200, content=PNG)
            if url.path == "/lp/s":
                self.assertIn("loginContext=example", request.headers["cookie"])
                return httpx.Response(200, json={"userId": 123, "ssecurity": SECURITY, "passToken": "not-used",
                                                 "location": "https://sts.api.io.mi.com/sts?fixture=callback"})
            if url.path == "/sts":
                self.assertNotIn("cookie", request.headers)
                return httpx.Response(302, headers={"Set-Cookie": f"serviceToken={TOKEN}; Secure", "Location": "https://redirect-not-followed.test/"})
            self.assertEqual(url.host, "de.api.io.mi.com")
            self.assertIn(f"serviceToken={TOKEN}", request.headers["cookie"])
            self.assertNotIn("loginContext", request.headers["cookie"])
            nonce = base64.b64decode(url.params["_nonce"])
            key = hashlib.sha256(base64.b64decode(SECURITY) + nonce).digest()
            request_body = json.loads(crypt(key, base64.b64decode(url.params["data"])))
            signature, _ = cloud_fields(url.path.removeprefix("/app"), request_body, SECURITY, nonce)
            self.assertEqual(dict(url.params), signature)
            if url.path.endswith("/gethome"):
                value = {"homelist": [{"id": 3, "roomlist": [{"name": "סלון", "dids": [device()["did"]]}]}]}
            elif url.path.endswith("/get_device_cnt"):
                value = {"share": {"share_family": [{"home_id": 4, "home_owner": 99}]}}
            else:
                if request_body["home_id"] == 3 and "start_did" not in request_body:
                    value = {"device_info": [device()], "has_more": True, "max_did": device()["did"]}
                elif request_body["home_id"] == 3:
                    self.assertEqual(request_body["start_did"], device()["did"])
                    value = {"device_info": []}
                else:
                    self.assertEqual(request_body["home_owner"], 99)
                    value = {"device_info": [device(SECOND)]}
            return httpx.Response(200, content=b64(crypt(key, json.dumps({"code": 0, "result": value}).encode())).encode())

        cloud = XiaomiCloud(httpx.MockTransport(handler))
        login = await cloud.begin()
        self.assertEqual(login.qr, PNG)
        account = await cloud.confirm(login)
        rows, restricted = await cloud.inventory(account, "de")
        self.assertFalse(restricted)
        self.assertEqual([(row["did"], room, shared) for row, room, shared in rows], [(device()["did"], "סלון", False),
                                                                                   (device(SECOND)["did"], None, True)])
        self.assertEqual(len(requested), 9)

    async def test_rejects_external_paths_redirects_and_xiaomi_challenge(self):
        for fake in ("https://account.xiaomi.com.evil.test/pass/qr/login", "https://account.xiaomi.com@evil.test/pass/qr/login",
                     "http://account.xiaomi.com/pass/qr/login", "https://account.xiaomi.com/private"):
            cloud = XiaomiCloud(httpx.MockTransport(lambda _: httpx.Response(200, json={"qr": fake, "lp": POLL, "timeout": 300})))
            with self.assertRaisesRegex(CloudError, "xiaomiProtocol"):
                await cloud.begin()
        redirect = XiaomiCloud(httpx.MockTransport(lambda _: httpx.Response(302, headers={"Location": "https://evil.test"})))
        with self.assertRaisesRegex(CloudError, "xiaomiUnavailable"):
            await redirect.confirm(Login(PNG, POLL, 120))
        challenge = XiaomiCloud(httpx.MockTransport(lambda _: httpx.Response(200, json={"notificationUrl": "https://account.xiaomi.com/identity/list"})))
        with self.assertRaisesRegex(CloudError, "xiaomiVerification"):
            await challenge.confirm(Login(PNG, POLL, 120))

    async def test_distinguishes_http_418_on_a_verified_filtered_connection(self):
        for issuer, code in (("NetFree Node Intermediate CA", "xiaomiNetFree"), ("Example CA", "xiaomiRequestRejected")):
            tls = SimpleNamespace(getpeercert=lambda: {"issuer": ((('commonName', issuer),),)})
            stream = SimpleNamespace(get_extra_info=lambda name: tls if name == "ssl_object" else None)
            cloud = XiaomiCloud(httpx.MockTransport(lambda _: httpx.Response(418, extensions={"network_stream": stream})))
            with self.assertRaises(CloudError) as captured:
                await cloud.confirm(Login(PNG, POLL, 120))
            self.assertEqual((captured.exception.code, captured.exception.stage, captured.exception.status), (code, "approval", 418))

    async def test_rejection_observations_omit_the_poll_ticket_and_body(self):
        tls = SimpleNamespace(getpeercert=lambda: {"issuer": ((('commonName', 'NetFree Node Intermediate CA'),),)})
        stream = SimpleNamespace(get_extra_info=lambda name: tls if name == "ssl_object" else None)
        cloud = XiaomiCloud(httpx.MockTransport(lambda _: httpx.Response(403, extensions={"network_stream": stream},
            text='<title>example</title><a href="https://netfree.link/blocked">Blocked</a>session-fixture-value',
            headers={"Content-Type": "text/html"})))
        with self.assertRaises(CloudError) as captured:
            await cloud.confirm(Login(PNG, POLL, 120))
        error = captured.exception
        self.assertEqual((error.code, error.stage, error.status), ("xiaomiNetFree", "approval", 403))
        self.assertEqual(error.target, "sgp.lp.account.xiaomi.com/lp/s")
        self.assertEqual(error.response_type, "html-with-netfree-link")
        plain = XiaomiCloud(httpx.MockTransport(lambda _: httpx.Response(403, json={"code": 1})))
        with self.assertRaisesRegex(CloudError, "xiaomiAuthorization"):
            await plain.confirm(Login(PNG, POLL, 120))


class ImportApiTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.folder = Path(scratch.name)
        web = self.folder / "web"
        web.mkdir()
        (web / "index.html").write_text("AirCare", encoding="utf8")
        self.transport = Transport()
        self.cloud = FakeCloud()
        self.offline = self.transport.states.pop("192.168.1.21")
        self.app = create_app(38738, self.folder / "aircare.sqlite3", self.folder / "vault", web=web,
            device_factory=lambda path, vault: Devices(path, vault, connection=self.transport.connect),
            import_factory=lambda ctl: XiaomiImport(ctl, cloud=self.cloud, probe=lambda ip: self.transport.states.get(ip, {}).get("id"),
                                                   poll_delay=0.02, cooldown=0))
        self.client = self.enterContext(TestClient(self.app, base_url=HOST))
        self.client.get("/")

    def wait_phase(self, phase):
        for _ in range(150):
            reply = self.client.get("/api/xiaomi", headers=HEADERS)
            for secret in (SECRET.hex(), TOKEN, SECURITY, "private-challenge", "192.168.1.20"):
                self.assertNotIn(secret, reply.text)
            snapshot = reply.json()["attempt"]
            if snapshot and snapshot["phase"] == phase:
                return snapshot
            time.sleep(0.02)
        self.fail(f"Expected {phase}; got {snapshot}")

    def test_qr_batch_import_pending_then_verified_without_cloud_and_preserves_history(self):
        self.assertEqual(self.client.post("/api/xiaomi", json={"region": "de"}).status_code, 403)
        self.assertEqual(self.client.post("/api/xiaomi", headers=HEADERS, json={"region": "xx"}).status_code, 422)
        self.assertEqual(self.client.post("/api/xiaomi", headers=HEADERS, json={"region": "de"}).status_code, 202)
        flow = self.wait_phase("qr")
        self.assertEqual(self.client.get(f"/api/xiaomi/{flow['id']}/qr", headers=HEADERS).content, PNG)
        self.cloud.allow.set()
        flow = self.wait_phase("ready")
        self.assertEqual(len(flow["devices"]), 3)
        wanted = [row for row in flow["devices"] if row["selectable"]]
        self.assertEqual({row["availability"] for row in wanted}, {"reachable", "offline"})
        self.assertEqual(self.client.post(f"/api/xiaomi/{flow['id']}/import", headers=HEADERS,
                                         json={"keys": [row["key"] for row in wanted]}).status_code, 202)
        done = self.wait_phase("done")
        self.assertEqual({row["code"] for row in done["results"]}, {"verified", "pending"})
        self.assertEqual(self.transport.writes, [])
        self.assertEqual(self.client.delete(f"/api/xiaomi/{flow['id']}", headers=HEADERS).status_code, 204)
        self.assertIsNone(self.client.get("/api/xiaomi", headers=HEADERS).json()["attempt"])
        overview = self.client.get("/api/devices", headers=HEADERS).json()["devices"]
        self.assertEqual({item["availability"] for item in overview}, {"pendingVerification", "online"})
        self.assertEqual(set(overview[1]["controls"]), set())
        self.transport.states["192.168.1.21"] = self.offline
        self.assertEqual(self.client.post(f"/api/devices/{SECOND}/refresh", headers=HEADERS).json()["availability"], "online")
        self.assertEqual(self.client.post(f"/api/devices/{ID}/command", headers=HEADERS,
                                         json={"field": "power", "value": False}).json()["outcome"]["state"], "verified")
        history = self.client.get(f"/api/devices/{ID}/history", headers=HEADERS).json()
        self.assertTrue(history["samples"])
        self.transport.states["192.168.1.31"] = self.transport.states.pop("192.168.1.20")
        self.cloud.rows = [(device(ip="192.168.1.31", name="שם אחר בענן"), "חדר אחר", False)]
        self.client.post("/api/xiaomi", headers=HEADERS, json={"region": "de"})
        flow = self.wait_phase("ready")
        self.assertTrue(flow["devices"][0]["registered"])
        self.client.post(f"/api/xiaomi/{flow['id']}/import", headers=HEADERS, json={"keys": [flow["devices"][0]["key"]]})
        self.wait_phase("done")
        first = next(row for row in self.client.get("/api/devices", headers=HEADERS).json()["devices"] if row["id"] == ID)
        self.assertEqual((first["name"], first["room"], first["ip"]), ("מטהר מהחשבון", "סלון", "192.168.1.31"))
        self.assertEqual(self.client.get(f"/api/devices/{ID}/history", headers=HEADERS).json(), history)
        self.assertEqual(len(list((self.folder / "vault").glob("*.dpapi"))), 2)
        for path in self.folder.glob("aircare.sqlite3*"):
            self.assertNotIn(SECRET, path.read_bytes())
            self.assertNotIn(TOKEN.encode(), path.read_bytes())

    def test_cancel_and_expiration_do_not_publish_a_late_login(self):
        self.client.post("/api/xiaomi", headers=HEADERS, json={"region": "de"})
        flow = self.wait_phase("qr")
        self.assertEqual(self.client.delete(f"/api/xiaomi/{flow['id']}", headers=HEADERS).status_code, 204)
        self.assertEqual(self.client.get(f"/api/xiaomi/{flow['id']}/qr", headers=HEADERS).status_code, 404)
        self.assertFalse(self.cloud.confirmed)
        self.cloud.seconds = 0.1
        self.client.post("/api/xiaomi", headers=HEADERS, json={"region": "de"})
        failed = self.wait_phase("failed")
        self.assertEqual(failed["error"], "xiaomiQrExpired")
        self.assertEqual(failed["errorStage"], "approval")
        self.assertEqual(self.client.get("/api/devices", headers=HEADERS).json()["devices"], [])

    def test_retries_a_temporary_poll_failure_without_resubmitting_login(self):
        confirm = self.cloud.confirm
        counts = {"poll": 0}

        async def temporary(login):
            counts["poll"] += 1
            if counts["poll"] <= 2:
                raise CloudError("xiaomiTransport", stage="approval", status=502)
            return await confirm(login)

        self.cloud.confirm = temporary
        self.cloud.allow.set()
        self.client.post("/api/xiaomi", headers=HEADERS, json={"region": "de"})
        self.assertEqual(len(self.wait_phase("ready")["devices"]), 3)
        self.assertEqual(counts["poll"], 3)

    def test_portable_snapshot_requires_local_reauthorization(self):
        response = self.client.post("/api/devices", headers=HEADERS, json={"ip": "192.168.1.20", "token": SECRET.hex(),
                                     "name": "מטהר", "room": "סלון"})
        self.assertEqual(response.status_code, 201)
        target = self.folder / "restored" / "aircare.sqlite3"
        target.parent.mkdir()
        with sqlite3.connect(self.folder / "aircare.sqlite3") as source, sqlite3.connect(target) as restored:
            source.backup(restored)
        source.close()
        restored.close()
        self.assertNotIn(SECRET, target.read_bytes())
        app = create_app(38738, target, target.parent / "credentials", web=self.folder / "web",
                         device_factory=lambda path, vault: Devices(path, vault, connection=self.transport.connect))
        with TestClient(app, base_url=HOST) as client:
            client.get("/")
            result = client.post(f"/api/devices/{ID}/refresh", headers=HEADERS).json()
            self.assertEqual((result["name"], result["availability"], result["controls"]), ("מטהר", "needsAuthorization", []))
            self.assertTrue(client.get(f"/api/devices/{ID}/history", headers=HEADERS).json()["samples"])

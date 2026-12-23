import asyncio
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

import hardware_ownership
from control import Controller
from hardware_ownership import hold_hardware
from run import create_app, diagnostic


class HardwareOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.name = hardware_ownership.NAME + ".Test." + uuid4().hex
        self.enterContext(patch.object(hardware_ownership, "NAME", self.name))
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_owner_death_releases_exclusion_across_processes(self):
        owner = self.enterContext(
            subprocess.Popen(
                [
                    # The Windows venv launcher may use a second process. Start the
                    # interpreter directly so terminate() targets the actual owner.
                    sys._base_executable,
                    "-c",
                    "from pathlib import Path\n"
                    "import sys, hardware_ownership as hw\n"
                    "hw.NAME = sys.argv[1]\n"
                    "with hw.hold_hardware():\n"
                    "    Path(sys.argv[2]).touch()\n"
                    "    sys.stdin.read()\n",
                    self.name,
                    str(self.directory / "held"),
                ],
                stdin=subprocess.PIPE,
                cwd=Path(hardware_ownership.__file__).parent,
            )
        )

        def terminate():
            if owner.poll() is None:
                owner.kill()
                owner.wait(timeout=10)

        self.addCleanup(terminate)
        self.wait_for_marker(owner, self.directory / "held")
        with self.assertRaisesRegex(OSError, "already held"), hold_hardware():
            self.fail("A second process acquired the reservation")
        terminate()
        with hold_hardware():
            with self.assertRaisesRegex(OSError, "already held"), hold_hardware():
                self.fail("A second runtime in the same process acquired the reservation")

    def test_isolated_reservations_do_not_weaken_production_exclusion(self):
        import hardware_scope

        # NAME is already randomized by setUp; no real reservation is touched.
        with patch.object(hardware_scope, "TEST_SCOPE", None), hold_hardware():
            with patch.object(hardware_scope, "TEST_SCOPE", "a" * 32), hold_hardware():
                with self.assertRaisesRegex(OSError, "already held"), hold_hardware():
                    self.fail("A second runtime acquired the same test reservation")
                with patch.object(hardware_scope, "TEST_SCOPE", "b" * 32), hold_hardware():
                    pass
                with patch.object(hardware_scope, "TEST_SCOPE", None):
                    with self.assertRaisesRegex(OSError, "already held"), hold_hardware():
                        self.fail("An isolated runtime released the production reservation")
            with self.assertRaisesRegex(OSError, "already held"), hold_hardware():
                self.fail("The production reservation was not retained")
        with patch.object(hardware_scope, "TEST_SCOPE", "a" * 32), hold_hardware():
            pass

    def wait_for_marker(self, owner, marker):
        deadline = monotonic() + 10
        while monotonic() < deadline and owner.poll() is None and not marker.exists():
            sleep(0.02)
        self.assertTrue(marker.exists(), "The subprocess did not acquire the native reservation")

    def test_hardware_runtime_and_cli_are_refused_before_starting_work(self):
        url = "http://127.0.0.1:38734"
        database = self.directory / "real.sqlite3"
        fake_controller = Mock()
        with hold_hardware():
            with self.assertRaisesRegex(OSError, "already held"):
                with TestClient(create_app(data=database, controller_factory=fake_controller), base_url=url):
                    self.fail("A competing server started")
            fake_controller.assert_not_called()
            self.assertFalse(database.exists())
            with (
                patch("run.lan.diagnose", new_callable=AsyncMock) as read,
                patch("run.lan.discover", new_callable=AsyncMock) as discover,
            ):
                for write_id, read_id in ((None, None), ("0x1", None), (None, "0x1")):
                    with self.assertRaisesRegex(OSError, "already held"):
                        asyncio.run(
                            diagnostic(
                                SimpleNamespace(ip="192.168.1.10", verify_brightness=write_id, expect_id=read_id)
                            )
                        )
                read.assert_not_awaited()
                discover.assert_not_awaited()
            with TestClient(
                create_app(data=self.directory / "preflight.sqlite3", preflight=True), base_url=url
            ) as client:
                response = client.get("/health")
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.json()["preflight"])
                self.assertEqual(client.post("/api/lighting/discovery", json={}).status_code, 403)

    def test_shutdown_keeps_reservation_until_device_worker_finishes(self):
        url = "http://127.0.0.1:38734"
        app = create_app(data=self.directory / "runtime.sqlite3")
        finished = []

        async def worker(_controller, beat):
            beat()
            try:
                await asyncio.Future()
            finally:
                with self.assertRaisesRegex(OSError, "already held"), hold_hardware():
                    self.fail("The runtime released the reservation before its worker finished")
                finished.append(True)

        async def failed_preview_cleanup():
            raise RuntimeError("preview cleanup failed")

        with patch.object(Controller, "loop", worker):
            with self.assertRaisesRegex(RuntimeError, "preview cleanup failed"):
                with TestClient(app, base_url=url) as client:
                    self.assertEqual(client.get("/health").status_code, 200)
                    app.state.restore_preview = failed_preview_cleanup
        self.assertEqual(finished, [True])
        with hold_hardware():
            pass

import io
import logging
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from local_home.request_log import _ActivityHandler
from local_home.service_log import service_log


class ServiceLogTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "service.log"
        root, server = logging.getLogger(), logging.getLogger("uvicorn")
        state = root.handlers[:], root.level, server.propagate
        self.addCleanup(lambda: (setattr(root, "handlers", state[0]), root.setLevel(state[1])))
        self.addCleanup(setattr, server, "propagate", state[2])
        root.handlers = []

    def test_a_service_of_platform_writes_no_file_and_reports_the_server_too(self):
        output = io.StringIO()
        # As uvicorn's default configuration leaves it.
        logging.getLogger("uvicorn").propagate = False
        with patch.dict(os.environ, {"HOMEHUB_LOG": "1"}), redirect_stdout(output), service_log(self.path):
            logging.getLogger("uvicorn.error").error("192.168.1.20 failed")
            logging.getLogger("fixture").info("started")
        self.assertEqual(
            output.getvalue(), 'homehub-log {"level": "error", "action": "log.uvicorn.error", "code": "error"}\n'
        )
        self.assertFalse(self.path.exists())

    def test_a_service_that_runs_by_itself_keeps_a_file_and_releases_it(self):
        with patch.dict(os.environ, {"HOMEHUB_LOG": ""}):
            with service_log(self.path):
                logging.getLogger("fixture").info("started")
            logging.getLogger("fixture").error("too late")
        self.assertRegex(self.path.read_text(encoding="utf-8"), r"^\S+ \S+ INFO:fixture:started\n$")
        self.assertEqual([h for h in logging.getLogger().handlers if not isinstance(h, _ActivityHandler)], [])
        self.path.unlink()

    def test_a_failure_still_releases_the_file(self):
        with patch.dict(os.environ, {"HOMEHUB_LOG": ""}), self.assertRaises(RuntimeError), service_log(self.path):
            raise RuntimeError
        self.path.unlink()


if __name__ == "__main__":
    unittest.main()

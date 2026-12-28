import asyncio
import io
import json
import logging
import os
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from local_home import json_files
from local_home.request_log import RequestLog, _ActivityHandler, log_activity, route_name

REQUEST = "0123456789abcdef0123456789abcdef"
CASES = Path(__file__).parents[4] / "tests" / "fixtures" / "activity-routes.json"


def lines(output):
    prefix = "homehub-log "
    return [json.loads(line.removeprefix(prefix)) for line in output.getvalue().splitlines() if line.startswith(prefix)]


async def send(app, method, path, request=None):
    messages = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def reply(message):
        messages.append(message)

    headers = [(b"x-homehub-request", request.encode())] if request else []
    await RequestLog(app)({"type": "http", "method": method, "path": path, "headers": headers}, receive, reply)
    return dict(messages[0].get("headers", ())) if messages else {}


@patch.dict(os.environ, {"HOMEHUB_LOG": "1"})
class RequestLogTests(unittest.TestCase):
    def run_app(self, *args, status=200, error=None):
        async def app(scope, receive, reply):
            log_activity("inside", "seen")
            if error:
                raise error
            await reply({"type": "http.response.start", "status": status, "headers": []})
            await reply({"type": "http.response.body", "body": b""})

        output = io.StringIO()
        with redirect_stdout(output):
            headers = asyncio.run(send(app, *args))
        return headers, lines(output)

    def test_route_names_match_the_shared_cases(self):
        for path, name in json.loads(CASES.read_text(encoding="utf-8")):
            self.assertEqual(route_name(path), name, path)

    def test_action_has_one_line_and_keeps_the_given_id(self):
        headers, logged = self.run_app("POST", "/api/devices/77/state", REQUEST)
        self.assertEqual(headers[b"x-homehub-request"].decode(), REQUEST)
        self.assertEqual([entry["request"] for entry in logged], [REQUEST, REQUEST])
        self.assertIsInstance(logged[1].pop("ms"), int)
        self.assertEqual(
            logged[1], {"level": "info", "action": "POST /api/devices/:id/state", "code": "http200", "request": REQUEST}
        )

    def test_forged_id_is_replaced_and_read_has_no_id(self):
        headers, logged = self.run_app("DELETE", "/api/devices", "not an id")
        self.assertRegex(headers[b"x-homehub-request"].decode(), r"^[a-f0-9]{32}$")
        self.assertEqual(logged[1]["request"], headers[b"x-homehub-request"].decode())
        headers, logged = self.run_app("GET", "/api/devices", REQUEST)
        self.assertEqual((headers, [entry["action"] for entry in logged]), ({}, ["inside"]))

    def test_failure_is_logged_and_still_raised(self):
        output = io.StringIO()

        async def broken(scope, receive, reply):
            raise RuntimeError("private address")

        with redirect_stdout(output), self.assertRaises(RuntimeError):
            asyncio.run(send(broken, "POST", "/api/devices"))
        self.assertEqual([(entry["level"], entry["code"]) for entry in lines(output)], [("error", "aborted")])
        self.assertNotIn("private", output.getvalue())

    def test_library_failure_is_logged_by_kind_without_its_text(self):
        output, logger = io.StringIO(), logging.getLogger("homehub.fixture")
        logger.propagate = False
        handler = _ActivityHandler(logging.WARNING)
        logger.addHandler(handler)
        try:
            with redirect_stdout(output):
                logger.info("nothing")
                try:
                    raise TimeoutError("192.168.1.20 did not answer")
                except TimeoutError:
                    logger.exception("device %s", "bedroom")
        finally:
            logger.removeHandler(handler)
        [entry] = lines(output)
        self.assertRegex(entry.pop("where"), r"test_request_log\.test_library_failure_is_logged_by_kind_\w+:\d+$")
        self.assertEqual(entry, {"level": "error", "action": "log.homehub.fixture", "code": "TimeoutError"})

    def test_busy_file_is_logged_with_its_number_and_the_line_that_met_it(self):
        output, logger = io.StringIO(), logging.getLogger("homehub.busy")
        logger.propagate = False
        handler = _ActivityHandler(logging.WARNING)
        logger.addHandler(handler)
        try:
            with (
                redirect_stdout(output),
                patch.object(json_files, "RETRY_AFTER", ()),
                patch.object(Path, "open", side_effect=PermissionError(13, "in use", "C:/Users/private")),
            ):
                try:
                    json_files.read_json(Path("private.json"), None)
                except PermissionError:
                    logger.exception("failed", extra={"activity": "worker:scheduler"})
        finally:
            logger.removeHandler(handler)
        [entry] = lines(output)
        self.assertRegex(entry.pop("where"), r"^local_home\.json_files\.read:\d+$")
        self.assertEqual(entry, {"level": "error", "action": "worker:scheduler", "code": "PermissionError.13"})
        self.assertNotIn("private", output.getvalue())

    def test_closed_reader_does_not_stop_the_application(self):
        class Closed(io.StringIO):
            def write(self, text):
                raise BrokenPipeError

        with redirect_stdout(Closed()):
            log_activity("inside", "seen")

    def test_nothing_is_printed_outside_platform(self):
        output = io.StringIO()
        with patch.dict(os.environ, {"HOMEHUB_LOG": ""}), redirect_stdout(output):
            log_activity("inside", "seen")
        self.assertEqual(output.getvalue(), "")


if __name__ == "__main__":
    unittest.main()

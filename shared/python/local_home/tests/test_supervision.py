import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from local_home.supervision import serve_managed


class ServeManagedTests(unittest.IsolatedAsyncioTestCase):
    async def test_the_file_of_the_supervisor_ends_long_answers_and_then_the_server(self):
        order = []
        server = SimpleNamespace(should_exit=False)

        async def serve():
            while not server.should_exit:  # noqa: ASYNC110 -- the attribute is all that the real server has
                await asyncio.sleep(0.01)
            order.append("server")

        server.serve = serve
        with tempfile.TemporaryDirectory() as folder:
            stop = Path(folder) / "stop"
            with (
                patch.dict(os.environ, {"HOMEHUB_STOP_FILE": str(stop)}),
                patch("local_home.supervision.report_warnings"),
            ):
                task = asyncio.create_task(serve_managed(server, lambda: order.append("streams")))
                await asyncio.sleep(0.05)
                self.assertEqual(order, [])
                stop.touch()
                await asyncio.wait_for(task, 5)
        self.assertEqual(order, ["streams", "server"])

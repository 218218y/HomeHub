import asyncio
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from application import create_app
from run import main


class ShutdownTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_listener_still_drains_active_journal_before_closing_database(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            database = root / "test.sqlite3"
            release = asyncio.Event()

            async def listen():
                raise RuntimeError("simulated listener failure")

            async def explain():
                await asyncio.Event().wait()

            app = create_app(
                database,
                web_directory=root,
                control_factory=lambda store, token: SimpleNamespace(store=store, listen=listen, explain=explain),
            )
            write = None
            try:
                with self.assertRaisesRegex(RuntimeError, "simulated listener failure"):
                    async with app.router.lifespan_context(app):
                        store = app.state.control.store
                        event = store.begin("fixture", "off")

                        async def finish_journal():
                            await release.wait()
                            store.finish(event, "verified")

                        write = asyncio.create_task(finish_journal())
                        app.state.writes.add(write)
                        await asyncio.sleep(0)
                        self.assertTrue(app.state.listener.done())
                        asyncio.get_running_loop().call_soon(release.set)
                self.assertTrue(write.done())
                write.result()
                self.assertTrue(app.state.stopping)
                with closing(sqlite3.connect(database)) as reopened:
                    self.assertEqual(
                        reopened.execute("SELECT result FROM events WHERE id=?", (event,)).fetchone(), ("verified",)
                    )
            finally:
                release.set()
                if write is not None:
                    await asyncio.gather(write, return_exceptions=True)


class StopFileTests(unittest.TestCase):
    def test_the_named_file_is_watched_and_a_platform_that_names_none_finds_the_former_one(self):
        with tempfile.TemporaryDirectory() as folder:
            data, named = Path(folder) / "data", Path(folder) / ".stop-1"
            for environment, watched in (({"HOMEHUB_STOP_FILE": str(named)}, named), ({}, data / "stop")):
                data.mkdir(exist_ok=True)
                watched.touch()
                seen = []
                kept = {key: value for key, value in os.environ.items() if key != "HOMEHUB_STOP_FILE"}
                with (
                    patch.dict(os.environ, {**kept, **environment}, clear=True),
                    patch("sys.argv", ["run.py", "--data", str(data)]),
                    patch("run.service_log"),
                    patch("run.create_app"),
                    patch("run.uvicorn"),
                    patch("run.serve_managed", new=lambda *_args: None),
                    patch("run.asyncio.run", new=lambda _task: seen.append(os.environ["HOMEHUB_STOP_FILE"])),
                ):
                    main()
                self.assertEqual(seen, [str(watched)])
                self.assertFalse(watched.exists(), "a file of the previous run must not stop this one")

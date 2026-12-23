import asyncio
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

from application import create_app


class ShutdownTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_listener_still_drains_active_journal_before_closing_database(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            database = root / "test.sqlite3"
            release = asyncio.Event()

            async def listen():
                raise RuntimeError("simulated listener failure")

            app = create_app(
                database,
                web_directory=root,
                control_factory=lambda store, token: SimpleNamespace(store=store, listen=listen),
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

import asyncio
import logging
import os
from contextlib import suppress
from pathlib import Path
from time import monotonic, time


LOG = logging.getLogger(__name__)


async def serve_managed(server):
    stop_file = os.environ.get("HOMEHUB_STOP_FILE")
    if not stop_file:
        return await server.serve()

    async def watch_stop():
        while not Path(stop_file).is_file():
            await asyncio.sleep(0.3)
        server.should_exit = True

    watcher = asyncio.create_task(watch_stop())
    try:
        await server.serve()
    finally:
        watcher.cancel()
        with suppress(asyncio.CancelledError):
            await watcher


class Worker:
    def __init__(self, name, factory, timeout, changed):
        self.name, self.factory, self.timeout, self.changed = name, factory, timeout, changed
        self.state = "starting"
        self.failures = 0
        self.last_progress = None
        self.deadline = None
        self.task = asyncio.create_task(self.run(), name=f"supervise:{name}")

    def beat(self):
        self.last_progress = time()
        self.deadline = monotonic() + self.timeout
        if self.state != "running":
            self.state = "running"
            self.changed()

    def health(self):
        stale = self.deadline is not None and monotonic() >= self.deadline
        state = "stopped" if self.task.done() else "stalled" if stale and self.state == "running" else self.state
        return {"state": state, "last_progress": self.last_progress, "failures": self.failures}

    async def run(self):
        delay = 1
        while True:
            self.deadline = monotonic() + self.timeout
            task = asyncio.create_task(self.factory(self.beat), name=self.name)
            healthy_since = monotonic()
            try:
                while not task.done():
                    remaining = self.deadline - monotonic()
                    if remaining <= 0:
                        raise TimeoutError(f"{self.name} missed its heartbeat")
                    await asyncio.wait({task}, timeout=remaining)
                task.result()
                raise RuntimeError(f"{self.name} stopped unexpectedly")
            except Exception:
                if monotonic() - healthy_since >= self.timeout and self.state == "running":
                    delay = 1
                    self.failures = 0
                self.failures += 1
                self.state = "retrying"
                self.changed()
                LOG.exception("Background worker %s failed; retry in %ss", self.name, delay)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)


def service_health(store, workers):
    components = {worker.name: worker.health() for worker in workers}
    try:
        store.db.execute("SELECT name FROM sqlite_master LIMIT 1").fetchone()
    except store.database_errors:
        LOG.exception("Database health check failed")
        components["database"] = {"state": "unavailable"}
    else:
        components["database"] = {"state": "running"}
    return {"running": all(item["state"] == "running" for item in components.values()), "components": components}

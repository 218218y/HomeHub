import asyncio
import logging
import os
from collections.abc import Awaitable, Callable, Iterable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from time import monotonic, time

import uvicorn

from .contracts import Json
from .request_log import report_warnings
from .storage import SQLiteStore
from .task_lifecycle import cancel_tasks
from .windows_sockets import complete_reset_connections

LOG = logging.getLogger(__name__)

# A background loop. It calls its argument to say that it still makes progress.
type Factory = Callable[[Callable[[], None]], Awaitable[None]]

# A wait that ends later than this was not a wait: the computer slept, or the whole process stood still.
SUSPENDED = 1.0


async def serve_managed(server: uvicorn.Server, stopping: Callable[[], None] | None = None) -> None:
    """Serve until the supervisor asks to stop. `stopping` ends the long answers that would delay that."""
    stop_file = os.environ.get("HOMEHUB_STOP_FILE")
    if not stop_file:
        return await server.serve()
    report_warnings()

    async def watch_stop() -> None:
        # The supervisor creates a local file. Nothing in this process can signal it.
        while not Path(stop_file).is_file():  # noqa: ASYNC110, ASYNC240
            await asyncio.sleep(0.3)
        if stopping:
            stopping()
        server.should_exit = True

    watcher = asyncio.create_task(watch_stop())
    try:
        with complete_reset_connections():
            await server.serve()
    finally:
        watcher.cancel()
        with suppress(asyncio.CancelledError):
            await watcher


@dataclass
class _HeartbeatLease:
    active: bool = True
    healthy_since: float | None = None


class Worker:
    """Own exactly one background attempt, including its cleanup and heartbeat."""

    def __init__(self, name: str, factory: Factory, timeout: float, changed: Callable[[], None]) -> None:
        if timeout <= 0:
            raise ValueError("Worker heartbeat timeout must be positive")
        self.name, self.factory, self.timeout, self.changed = name, factory, timeout, changed
        self.state = "starting"
        self.failures = 0
        self.last_progress: float | None = None
        self.deadline: float | None = None
        self.task = asyncio.create_task(self.run(), name=f"supervise:{name}")

    def notify(self) -> None:
        try:
            self.changed()
        except Exception:
            LOG.exception("Background worker %s health notification failed", self.name)

    def health(self) -> Json:
        stale = self.deadline is not None and monotonic() >= self.deadline
        state = (
            "stopped"
            if self.task.done()
            else "stalled"
            if stale and self.state in {"starting", "running"}
            else self.state
        )
        return {"state": state, "last_progress": self.last_progress, "failures": self.failures}

    async def run(self) -> None:
        delay = 1
        while True:
            self.state = "starting"
            self.deadline = monotonic() + self.timeout
            lease = _HeartbeatLease()

            def beat(lease: _HeartbeatLease = lease) -> None:
                if not lease.active:
                    return
                now = monotonic()
                self.last_progress = time()
                self.deadline = now + self.timeout
                if self.state != "running":
                    lease.healthy_since = now
                    self.state = "running"
                    self.notify()

            async def attempt(heartbeat: Callable[[], None]) -> None:
                # Factory failures are handled by the same restart policy.
                await self.factory(heartbeat)

            # Each callback closes over its own validity token (not the next attempt).
            task = asyncio.create_task(attempt(beat), name=self.name)
            self.notify()
            try:
                while not task.done():
                    remaining = self.deadline - monotonic()
                    if remaining <= 0:
                        raise TimeoutError(f"{self.name} missed its heartbeat")
                    asked = monotonic()
                    await asyncio.wait({task}, timeout=remaining)
                    if monotonic() - asked - remaining > SUSPENDED:
                        # The attempt could not report either. Give it a whole window again
                        # instead of cancelling a healthy worker and the command it is sending.
                        self.deadline = monotonic() + self.timeout
                if task.cancelled():
                    raise RuntimeError(f"{self.name} canceled unexpectedly")
                task.result()
                raise RuntimeError(f"{self.name} stopped unexpectedly")
            except Exception:
                healthy_since = lease.healthy_since
                if healthy_since is not None and monotonic() - healthy_since >= self.timeout:
                    delay = 1
                    self.failures = 0
                self.failures += 1
                self.state = "retrying"
                lease.active = False
                self.deadline = None
                self.notify()
                LOG.exception(
                    "Background worker %s failed; retry in %ss",
                    self.name,
                    delay,
                    extra={"activity": f"worker:{self.name}"},
                )
            finally:
                lease.active = False
                await cancel_tasks((task,))
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)


async def stop_workers(workers: Iterable[Worker]) -> None:
    """Cancel all producers first, then wait for their owned work to settle."""
    await cancel_tasks(worker.task for worker in workers)


def service_health(store: SQLiteStore, workers: Iterable[Worker]) -> Json:
    components = {worker.name: worker.health() for worker in workers}
    try:
        store.db.execute("SELECT name FROM sqlite_master LIMIT 1").fetchone()
    except store.database_errors:
        LOG.exception("Database health check failed")
        components["database"] = {"state": "unavailable"}
    else:
        components["database"] = {"state": "running"}
    return {"running": all(item["state"] == "running" for item in components.values()), "components": components}

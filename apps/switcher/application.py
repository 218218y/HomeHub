import asyncio
import sys
from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from boundary import register_boundary, register_refusals
from control import Control
from local_home.navigation import home_redirect
from local_home.request_log import RequestLog
from local_home.task_lifecycle import cancel_tasks
from routes import (
    register_device_routes,
    register_overview_routes,
    register_schedule_routes,
    register_settings_routes,
)
from shared_log import SharedLog
from store import Store

PORT = 38735
VERSION = "0.2.0"
WEB = Path(__file__).resolve().parent / ("web" if getattr(sys, "frozen", False) else "build/web")

type Lifespan = Callable[[FastAPI], AbstractAsyncContextManager[None]]
type ControlFactory = Callable[[Store, str | None], Control]


def service_lifespan(
    database: Path, token: str | None, control_factory: ControlFactory, *, preflight: bool, discovery_enabled: bool
) -> Lifespan:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        store = Store(database)
        workers: tuple[asyncio.Task[None], ...] = ()
        app.state.listener = None
        app.state.writes = set()
        app.state.stream_count = 0
        app.state.summary_running = False
        app.state.stopping = False
        try:
            app.state.control = control_factory(store, token)
            app.state.log = SharedLog(database.parent, store)
            if discovery_enabled and not preflight:
                listener = app.state.listener = asyncio.create_task(app.state.control.listen())
                workers = (
                    listener,
                    asyncio.create_task(app.state.control.explain()),
                    asyncio.create_task(app.state.log.share()),
                )
            yield
        finally:
            app.state.stopping = True
            try:
                await cancel_tasks(workers)
                for task in workers:
                    if not task.cancelled():
                        task.result()
            finally:
                try:
                    writes = tuple(app.state.writes)
                    if writes:
                        try:
                            await asyncio.wait(writes, timeout=12)
                        finally:
                            # Even a listener failure or a canceled shutdown must
                            # not close SQLite while command journals are active.
                            await cancel_tasks(writes)
                finally:
                    store.db.close()

    return lifespan


def create_app(
    database: Path,
    port: int = PORT,
    token: str | None = None,
    control_factory: ControlFactory = Control,
    *,
    preflight: bool = False,
    discovery_enabled: bool = True,
    web_directory: Path = WEB,
) -> FastAPI:
    app = FastAPI(
        title="Switcher Local",
        version=VERSION,
        lifespan=service_lifespan(
            database, token, control_factory, preflight=preflight, discovery_enabled=discovery_enabled
        ),
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    register_boundary(app, port, preflight=preflight)
    app.add_middleware(RequestLog)
    register_refusals(app)
    register_overview_routes(app, preflight=preflight)
    register_device_routes(app)
    register_schedule_routes(app)
    register_settings_routes(app, preflight=preflight)
    register_pages(app, web_directory)
    return app


def register_pages(app: FastAPI, web_directory: Path) -> None:
    app.add_api_route("/home", home_redirect, methods=["GET", "HEAD"], include_in_schema=False)
    app.mount("/", StaticFiles(directory=web_directory, html=True), name="web")

import asyncio
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles

from boundary import register_boundary, register_refusals
from control import Control
from local_home.request_log import RequestLog
from local_home.task_lifecycle import cancel_tasks
from routes import (
    register_device_routes,
    register_overview_routes,
    register_schedule_routes,
    register_settings_routes,
)
from store import Store

PORT = 38735
VERSION = "0.2.0"
WEB = Path(__file__).resolve().parent / ("web" if getattr(sys, "frozen", False) else "build/web")


def service_lifespan(database, token, control_factory, *, preflight, discovery_enabled):
    @asynccontextmanager
    async def lifespan(app):
        store = Store(database)
        listener = None
        app.state.listener = None
        app.state.writes = set()
        app.state.stream_count = 0
        app.state.summary_running = False
        app.state.stopping = False
        try:
            app.state.control = control_factory(store, token)
            if discovery_enabled and not preflight:
                listener = app.state.listener = asyncio.create_task(app.state.control.listen())
            yield
        finally:
            app.state.stopping = True
            try:
                if listener is not None:
                    await cancel_tasks((listener,))
                    if not listener.cancelled():
                        listener.result()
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
    database,
    port=PORT,
    token=None,
    control_factory=Control,
    *,
    preflight=False,
    discovery_enabled=True,
    web_directory=WEB,
):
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


def register_pages(app, web_directory):
    @app.api_route("/home", methods=["GET", "HEAD"], include_in_schema=False)
    async def home():
        raw = os.environ.get("HOMEHUB_HOME_PORT", "")
        port = int(raw) if len(raw) <= 5 and raw.isascii() and raw.isdecimal() else 38732
        return RedirectResponse(f"http://127.0.0.1:{port if 1024 <= port <= 65535 else 38732}/", status_code=302)

    app.mount("/", StaticFiles(directory=web_directory, html=True), name="web")

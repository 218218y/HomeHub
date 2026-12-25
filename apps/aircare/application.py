import os
import re
import secrets
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse

from boundary import register_boundary, register_refusals
from device_routes import register_device_routes, register_overview_routes
from devices import Devices, Vault
from local_home.navigation import home_redirect
from local_home.request_log import RequestLog
from local_home.supervision import Worker, service_health, stop_workers
from schedules import ScheduleLibrary
from xiaomi_import import XiaomiImport
from xiaomi_routes import register_xiaomi_routes

VERSION = "0.3.2"
COOKIE = "homehub_aircare"
ROOT = Path(__file__).resolve().parent
WEB = ROOT / ("web" if getattr(sys, "frozen", False) else "build/web")


def create_app(
    port, database, credentials, *, preflight=False, web=WEB, device_factory=Devices, import_factory=XiaomiImport
):
    session = secrets.token_urlsafe(32)

    @asynccontextmanager
    async def lifespan(app):
        ctl = device_factory(database, Vault(credentials))
        app.state.ctl = ctl
        app.state.schedules = ScheduleLibrary(Path(database).parent, ctl)
        app.state.workers = []
        importer = None
        try:
            importer = app.state.xiaomi = import_factory(ctl)
            if not preflight:
                app.state.workers.append(Worker("deviceMonitor", ctl.monitor, 45, lambda: None))
            yield
        finally:
            try:
                if importer is not None:
                    await importer.stop()
            finally:
                try:
                    await stop_workers(app.state.workers)
                finally:
                    try:
                        await ctl.drain_operations()
                    finally:
                        ctl.db.close()

    app = FastAPI(title="AirCare", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    register_refusals(app)
    register_boundary(app, port, COOKIE, session, preflight=preflight)
    app.add_middleware(RequestLog)

    @app.get("/")
    async def index():
        result = FileResponse(web / "index.html")
        result.set_cookie(COOKIE, session, httponly=True, samesite="strict")
        return result

    app.add_api_route("/home", home_redirect, methods=["GET", "HEAD"], include_in_schema=False)

    @app.get("/assets/{name}")
    async def assets(name):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.(?:js|css|svg|woff2)", name) or not (web / "assets" / name).is_file():
            raise HTTPException(404)
        return FileResponse(web / "assets" / name)

    @app.get("/health")
    async def health():
        result = service_health(app.state.ctl.store, app.state.workers)
        return JSONResponse(
            {"service": "aircare", "version": VERSION, "preflight": preflight, "processId": os.getpid(), **result},
            200 if result["running"] else 503,
        )

    register_overview_routes(app)
    register_xiaomi_routes(app)

    register_device_routes(app)
    return app

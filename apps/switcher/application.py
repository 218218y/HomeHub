import asyncio
import json
import os
import sqlite3
import sys
from contextlib import asynccontextmanager, suppress
from importlib.metadata import version
from pathlib import Path
from typing import Annotated

from aioswitcher.bridge import SWITCHER_UDP_BROADCAST_PORTS
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, model_validator

from control import Control, DeviceError
from local_home.command_state import command_outcome
from local_home.navigation import shortcut_frame_ancestor
from local_home.request_log import RequestLog
from local_home.task_lifecycle import cancel_tasks
from store import Store

PORT = 38735
VERSION = "0.2.0"
WEB = Path(__file__).resolve().parent / ("web" if getattr(sys, "frozen", False) else "build/web")
Uid = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{24}$")]
Clock = Annotated[str, StringConstraints(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Power(Body):
    on: StrictBool
    minutes: Annotated[StrictInt, Field(ge=1, le=180)] | None = None

    @model_validator(mode="after")
    def validate_timer(self):
        if not self.on and self.minutes is not None:
            raise ValueError("a timer can only be used when turning on")
        return self


class Preferences(Body):
    alias: str = Field("", max_length=70)
    room: str = Field("", max_length=45)
    favorite: StrictBool = False


class BackupDevice(Preferences):
    id: Uid


class Backup(Body):
    version: Annotated[StrictInt, Field(ge=1, le=1)]
    devices: list[BackupDevice] = Field(max_length=100)

    @model_validator(mode="after")
    def unique_devices(self):
        if len({row.id for row in self.devices}) != len(self.devices):
            raise ValueError("duplicate devices")
        return self


class Schedule(Body):
    revision: Uid
    start: Clock
    end: Clock
    days: set[Annotated[StrictInt, Field(ge=0, le=6)]] = Field(min_length=1, max_length=7)

    @model_validator(mode="after")
    def validate_times(self):
        if self.start == self.end:
            raise ValueError("start and end must be different")
        return self


class ScheduleRevision(Body):
    revision: Uid


class ScheduleState(ScheduleRevision):
    enabled: StrictBool


class AutoShutdown(Body):
    minutes: Annotated[StrictInt, Field(ge=0, le=1440)]
    expected_seconds: Annotated[StrictInt, Field(ge=0, le=0xFFFFFFFF)]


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
    authority = f"127.0.0.1:{port}"
    origin = f"http://{authority}"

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

    app = FastAPI(
        title="Switcher Local", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )

    @app.middleware("http")
    async def protect(request: Request, call_next):
        headers = request.headers
        api = request.url.path.startswith("/api/")
        if headers.get("host") != authority:
            return JSONResponse({"detail": "host"}, status_code=403)
        if preflight and (request.url.path != "/health" or request.method != "GET"):
            return JSONResponse({"detail": "preflight"}, status_code=403)
        if api and (
            headers.get("origin") not in {None, origin}
            or headers.get("sec-fetch-site") not in {None, "same-origin", "none"}
        ):
            return JSONResponse({"detail": "origin"}, status_code=403)
        if request.method not in {"GET", "HEAD"}:
            if not api or headers.get("origin") != origin or headers.get("x-switcher-client") != "web":
                return JSONResponse({"detail": "origin"}, status_code=403)
            if headers.get("content-type", "").split(";")[0] != "application/json":
                return JSONResponse({"detail": "json_required"}, status_code=415)
            length = headers.get("content-length", "")
            limit = 32000 if request.url.path == "/api/backup" else 4096
            if (
                not length.isascii()
                or not length.isdecimal()
                or len(length) > 5
                or int(length) > limit
                or "transfer-encoding" in headers
            ):
                return JSONResponse({"detail": "body_size"}, status_code=413)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            f"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors {shortcut_frame_ancestor(request)}; form-action 'self'"
        )
        return response

    app.add_middleware(RequestLog)

    @app.exception_handler(DeviceError)
    async def unavailable(request: Request, error: DeviceError):
        return JSONResponse({"detail": error.code}, status_code=error.status)

    @app.exception_handler(sqlite3.Error)
    async def storage_unavailable(request: Request, error: sqlite3.Error):
        app.state.control.storage_failed()
        return JSONResponse({"detail": "storage_unavailable"}, status_code=503)

    async def finish_write(coro):
        if app.state.stopping:
            coro.close()
            raise DeviceError("busy")
        task = asyncio.create_task(coro)
        app.state.writes.add(task)

        def done(task):
            app.state.writes.discard(task)
            if not task.cancelled():
                task.exception()

        task.add_done_callback(done)
        return await asyncio.shield(task)

    async def dispatch_command(coro):
        result = await finish_write(coro)
        return {"result": result, "outcome": command_outcome(result)}

    @app.get("/health")
    async def health():
        control = app.state.control
        listener = app.state.listener
        discovery = "disabled" if listener is None else "stopped" if listener.done() else control.discovery
        return {
            "service": "switcher-local",
            "version": VERSION,
            "discovery": discovery,
            "preflight": preflight,
            "ready": discovery in {"listening", "disabled"},
            "storage_error": control.storage_error,
            "discovery_restarts": control.discovery_restarts,
        }

    @app.get("/api/devices")
    async def devices():
        return app.state.control.snapshot()

    @app.get("/api/events")
    async def events():
        control = app.state.control
        if app.state.stream_count >= 8:
            raise HTTPException(503, "stream_limit")

        async def stream():
            if app.state.stream_count >= 8:
                return
            app.state.stream_count += 1
            try:
                while not app.state.stopping:
                    changed = control.changed
                    yield f"data: {json.dumps(control.snapshot())}\n\n"
                    try:
                        await asyncio.wait_for(changed.wait(), 5)
                    except TimeoutError:
                        pass
                    await asyncio.sleep(0.2)
            finally:
                app.state.stream_count -= 1

        return StreamingResponse(stream(), media_type="text/event-stream")

    @app.get("/api/summary")
    async def summary():
        control = app.state.control
        if app.state.summary_running:
            return {"result": "busy"}
        app.state.summary_running = True
        limit = asyncio.Semaphore(3)

        async def fill(device):
            async with limit:
                uid = device["id"]
                if device["auto_shutdown"] and device["auto_seconds"] is None:
                    with suppress(DeviceError):
                        await control.refresh(uid)
                cached = device["schedule_summary"]
                if device["schedules"] and (cached is None or cached["stale"]):
                    with suppress(DeviceError):
                        await control.schedules(uid)

        try:
            await asyncio.gather(*(fill(row) for row in control.snapshot()["devices"] if row["online"]))
        finally:
            app.state.summary_running = False
        return {"result": "ready"}

    @app.patch("/api/devices/{uid}/preferences")
    async def preferences(uid: Uid, body: Preferences):
        control = app.state.control
        if not control.store.preferences(uid, body.model_dump(exclude_unset=True)):
            raise HTTPException(404, "unknown_device")
        control.notify()
        return {"result": "saved"}

    @app.post("/api/devices/{uid}/power")
    async def power(uid: Uid, body: Power):
        return await dispatch_command(app.state.control.power(uid, body.on, body.minutes))

    @app.get("/api/devices/{uid}/state")
    async def refresh_state(uid: Uid):
        return await app.state.control.refresh(uid)

    @app.get("/api/devices/{uid}/auto-shutdown")
    async def get_auto_shutdown(uid: Uid):
        return await app.state.control.auto_shutdown(uid)

    @app.patch("/api/devices/{uid}/auto-shutdown")
    async def set_auto_shutdown(uid: Uid, body: AutoShutdown):
        reply = await finish_write(app.state.control.auto_shutdown(uid, body.minutes, body.expected_seconds))
        return {**reply, "outcome": command_outcome(reply["result"])}

    @app.get("/api/devices/{uid}/schedules")
    async def schedules(uid: Uid, cached: bool = False):
        control = app.state.control
        live = control.live.get(uid)
        if cached and live and live.schedules is not None:
            return live.schedules
        return await control.schedules(uid)

    @app.post("/api/devices/{uid}/schedules")
    async def create_schedule(uid: Uid, body: Schedule):
        values = {"start": body.start, "end": body.end, "days": sorted(body.days), "enabled": True}
        return await dispatch_command(app.state.control.schedules(uid, expected=body.revision, new=values))

    @app.patch("/api/devices/{uid}/schedules/{slot}")
    async def set_schedule_enabled(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: ScheduleState):
        return await dispatch_command(
            app.state.control.schedules(uid, expected=body.revision, toggle=(str(slot), body.enabled))
        )

    @app.put("/api/devices/{uid}/schedules/{slot}")
    async def edit_schedule(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: Schedule):
        values = {"start": body.start, "end": body.end, "days": sorted(body.days)}
        return await dispatch_command(
            app.state.control.schedules(uid, expected=body.revision, edit=(str(slot), values))
        )

    @app.delete("/api/devices/{uid}/schedules/{slot}")
    async def delete_schedule(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: ScheduleRevision):
        return await dispatch_command(app.state.control.schedules(uid, expected=body.revision, delete=str(slot)))

    @app.get("/api/history")
    async def history():
        return app.state.control.store.history()

    @app.patch("/api/alerts/{event}")
    async def acknowledge(event: Annotated[int, Field(ge=1)], body: Body):
        if not app.state.control.store.acknowledge(event):
            raise HTTPException(404, "unknown_alert")
        app.state.control.notify()
        return {"result": "saved"}

    @app.get("/api/backup")
    async def export_backup():
        return {"version": 1, "devices": app.state.control.store.export_preferences()}

    @app.put("/api/backup")
    async def import_backup(body: Backup):
        control = app.state.control
        restored = control.store.restore_preferences(body.devices)
        control.notify()
        return {"restored": restored}

    @app.get("/api/diagnostics")
    async def diagnostics():
        snapshot = app.state.control.snapshot()
        return {
            **await health(),
            "aioswitcher": version("aioswitcher"),
            "udp_ports": SWITCHER_UDP_BROADCAST_PORTS,
            "streams": app.state.stream_count,
            "alerts": len(snapshot["alerts"]),
            "devices": [
                {key: row[key] for key in ("model", "online", "age", "reading_age", "tcp", "auth_required")}
                for row in snapshot["devices"]
            ],
        }

    @app.get("/api/schema")
    async def schema():
        return app.openapi()

    @app.api_route("/home", methods=["GET", "HEAD"], include_in_schema=False)
    async def home():
        raw = os.environ.get("HOMEHUB_HOME_PORT", "")
        port = int(raw) if len(raw) <= 5 and raw.isascii() and raw.isdecimal() else 38732
        return RedirectResponse(f"http://127.0.0.1:{port if 1024 <= port <= 65535 else 38732}/", status_code=302)

    app.mount("/", StaticFiles(directory=web_directory, html=True), name="web")
    return app

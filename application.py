import asyncio
import json
from contextlib import asynccontextmanager, suppress
from importlib.metadata import version
from pathlib import Path
from typing import Annotated

from aioswitcher.bridge import SWITCHER_UDP_BROADCAST_PORTS
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, model_validator

from control import Control, DeviceError
from store import Store

PORT = 38735
VERSION = "0.1.0"
WEB = Path(__file__).resolve().parent / "web"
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
    alias: str = Field(max_length=70)
    room: str = Field(max_length=45)
    favorite: StrictBool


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
    expected_seconds: Annotated[StrictInt, Field(ge=0, le=0xffffffff)]


def create_app(database, port=PORT, token=None, control_factory=Control):
    authority = f"127.0.0.1:{port}"
    origin = f"http://{authority}"

    @asynccontextmanager
    async def lifespan(app):
        store = Store(database)
        app.state.control = control_factory(store, token)
        listener = asyncio.create_task(app.state.control.listen())
        try:
            yield
        finally:
            listener.cancel()
            with suppress(asyncio.CancelledError):
                await listener
            store.db.close()

    app = FastAPI(title="Switcher Local", version=VERSION, lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def protect(request: Request, call_next):
        headers = request.headers
        api = request.url.path.startswith("/api/")
        if headers.get("host") != authority:
            return JSONResponse({"detail": "host"}, status_code=403)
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
            if not length.isdecimal() or len(length) > 4 or int(length) > 4096:
                return JSONResponse({"detail": "body_size"}, status_code=413)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        )
        return response

    @app.exception_handler(DeviceError)
    async def unavailable(request: Request, error: DeviceError):
        return JSONResponse({"detail": error.code}, status_code=error.status)

    @app.get("/health")
    async def health():
        return {"service": "switcher-local", "version": VERSION, "discovery": app.state.control.discovery}

    @app.get("/api/devices")
    async def devices():
        return app.state.control.snapshot()

    @app.get("/api/events")
    async def events():
        control = app.state.control

        async def stream():
            while True:
                changed = control.changed
                yield f"data: {json.dumps(control.snapshot())}\n\n"
                try:
                    await asyncio.wait_for(changed.wait(), 5)
                except TimeoutError:
                    pass
                await asyncio.sleep(0.2)

        return StreamingResponse(stream(), media_type="text/event-stream")

    @app.patch("/api/devices/{uid}/preferences")
    async def preferences(uid: Uid, body: Preferences):
        control = app.state.control
        if not control.store.preferences(uid, body.alias, body.room, body.favorite):
            raise HTTPException(404, "unknown_device")
        control.notify()
        return {"result": "saved"}

    @app.post("/api/devices/{uid}/power")
    async def power(uid: Uid, body: Power):
        result = await app.state.control.power(uid, body.on, body.minutes)
        return {"result": result}

    @app.get("/api/devices/{uid}/auto-shutdown")
    async def get_auto_shutdown(uid: Uid):
        return await app.state.control.auto_shutdown(uid)

    @app.patch("/api/devices/{uid}/auto-shutdown")
    async def set_auto_shutdown(uid: Uid, body: AutoShutdown):
        return await app.state.control.auto_shutdown(uid, body.minutes, body.expected_seconds)

    @app.get("/api/devices/{uid}/schedules")
    async def schedules(uid: Uid):
        return await app.state.control.schedules(uid)

    @app.post("/api/devices/{uid}/schedules")
    async def create_schedule(uid: Uid, body: Schedule):
        values = {"start": body.start, "end": body.end, "days": sorted(body.days), "enabled": True}
        result = await app.state.control.schedules(uid, expected=body.revision, new=values)
        return {"result": result}

    @app.patch("/api/devices/{uid}/schedules/{slot}")
    async def set_schedule_enabled(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: ScheduleState):
        result = await app.state.control.schedules(uid, expected=body.revision, toggle=(str(slot), body.enabled))
        return {"result": result}

    @app.delete("/api/devices/{uid}/schedules/{slot}")
    async def delete_schedule(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: ScheduleRevision):
        result = await app.state.control.schedules(uid, expected=body.revision, delete=str(slot))
        return {"result": result}

    @app.get("/api/history")
    async def history():
        return app.state.control.store.history()

    @app.get("/api/diagnostics")
    async def diagnostics():
        snapshot = app.state.control.snapshot()
        return {"version": VERSION, "aioswitcher": version("aioswitcher"),
                "discovery": snapshot["discovery"], "udp_ports": SWITCHER_UDP_BROADCAST_PORTS,
                "devices": [{key: row[key] for key in ("model", "online", "age", "auth_required")}
                            for row in snapshot["devices"]]}

    @app.get("/api/schema")
    async def schema():
        return app.openapi()

    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
    return app

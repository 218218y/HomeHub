import hmac
import os
import re
import secrets
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pywintypes
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictBool, StrictInt, field_validator

from devices import DeviceError, Devices, Vault
from local_home.navigation import home_redirect, shortcut_frame_ancestor
from local_home.request_log import RequestLog
from local_home.supervision import Worker, service_health, stop_workers
from miot import ConnectionFailure, IdentityMismatch, UnsupportedModel, local_address
from schedules import ScheduleEdit, ScheduleLibrary, ScheduleSettings
from xiaomi_cloud import CloudError
from xiaomi_import import XiaomiImport
from xiaomi_routes import register_xiaomi_routes

VERSION = "0.3.2"
COOKIE = "homehub_aircare"
ROOT = Path(__file__).resolve().parent
WEB = ROOT / ("web" if getattr(sys, "frozen", False) else "build/web")


class Enrollment(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    ip: str = Field(max_length=15)
    token: SecretStr
    name: str = Field(min_length=1, max_length=64)
    room: str = Field(default="", max_length=64)

    @field_validator("ip")
    @classmethod
    def valid_ip(cls, value):
        return local_address(value)

    @field_validator("token")
    @classmethod
    def valid_token(cls, value):
        if not re.fullmatch(r"[a-fA-F0-9]{32}", value.get_secret_value()):
            raise ValueError("Invalid token")
        return value


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    field: str = Field(max_length=24, pattern=r"^[a-zA-Z][a-zA-Z0-9]*$")
    value: StrictBool | StrictInt
    scheduleBudgetMs: StrictInt | None = Field(default=None, ge=1, le=12000)


class ScheduledCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    power: StrictBool
    settings: ScheduleSettings
    budgetMs: StrictInt = Field(ge=1, le=12000)


def create_app(
    port, database, credentials, *, preflight=False, web=WEB, device_factory=Devices, import_factory=XiaomiImport
):
    host = f"127.0.0.1:{port}"
    origin = "http://" + host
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

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, _error):
        return JSONResponse({"detail": "invalidInput"}, 422)

    @app.exception_handler(DeviceError)
    async def device_error(_request, error):
        return JSONResponse({"detail": error.code}, 404 if error.code == "notFound" else 409)

    @app.exception_handler(CloudError)
    async def xiaomi_error(_request, error):
        return JSONResponse({"detail": error.code}, 404 if error.code == "xiaomiNoAttempt" else 409)

    @app.middleware("http")
    async def boundary(request: Request, call_next):
        headers = request.headers
        path = request.url.path
        if headers.get("host") != host or headers.get("origin", origin) != origin:
            return Response(status_code=403)
        if preflight and (path != "/health" or request.method != "GET"):
            return Response(status_code=403)
        if path.startswith("/api/"):
            if not hmac.compare_digest(request.cookies.get(COOKIE, "").encode(), session.encode()):
                return JSONResponse({"detail": "sessionExpired"}, 401)
            if (
                headers.get("x-aircare-client") != "web"
                or headers.get("sec-fetch-site", "same-origin") != "same-origin"
                or request.method not in {"GET", "HEAD"}
                and headers.get("origin") != origin
            ):
                return Response(status_code=403)
            size = headers.get("content-length", "0")
            if headers.get("transfer-encoding") or not re.fullmatch(r"[0-9]{1,5}", size) or int(size) > 4096:
                return Response(status_code=413)
        reply = await call_next(request)
        reply.headers.update(
            {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
                f"img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors {shortcut_frame_ancestor(request)}; form-action 'self'",
            }
        )
        return reply

    app.add_middleware(RequestLog)

    @app.get("/")
    async def index():
        result = FileResponse(web / "index.html")
        result.set_cookie(COOKIE, session, httponly=True, samesite="strict")
        return result

    app.add_api_route("/home", home_redirect, methods=["GET", "HEAD"], include_in_schema=False)

    @app.get("/assets/{name}")
    async def assets(name):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.(?:js|css|svg)", name) or not (web / "assets" / name).is_file():
            raise HTTPException(404)
        return FileResponse(web / "assets" / name)

    @app.get("/health")
    async def health():
        result = service_health(app.state.ctl.store, app.state.workers)
        return JSONResponse(
            {"service": "aircare", "version": VERSION, "preflight": preflight, "processId": os.getpid(), **result},
            200 if result["running"] else 503,
        )

    @app.get("/api/devices")
    async def overview(viewing: str | None = None):
        return {"devices": app.state.ctl.overview(viewing), "scheduleProtocol": 2}

    @app.get("/api/schedules")
    async def schedules():
        return app.state.schedules.overview()

    @app.post("/api/schedules")
    async def change_schedule(body: ScheduleEdit):
        return app.state.schedules.change(body)

    register_xiaomi_routes(app)

    async def enroll(body, expected=None):
        try:
            return await app.state.ctl.add(
                body.ip, bytes.fromhex(body.token.get_secret_value()), body.name, body.room, expected
            )
        except UnsupportedModel:
            raise HTTPException(422, "unsupportedModel") from None
        except IdentityMismatch:
            raise HTTPException(409, "identityMismatch") from None
        except ConnectionFailure:
            raise HTTPException(502, "authorizationUnverified") from None
        except (OSError, pywintypes.error):
            raise HTTPException(503, "vaultUnavailable") from None

    @app.post("/api/devices", status_code=201)
    async def add(body: Enrollment):
        return await enroll(body)

    @app.patch("/api/devices/{identity}")
    async def reconnect(identity: str, body: Enrollment):
        return await enroll(body, identity)

    @app.post("/api/devices/{identity}/refresh")
    async def refresh(identity):
        return await app.state.ctl.refresh(identity)

    @app.post("/api/devices/{identity}/command")
    async def command(identity: str, body: Command):
        if body.scheduleBudgetMs is not None:
            if body.field != "power":
                raise HTTPException(422, "invalidInput")
            return {
                "outcome": await app.state.ctl.command(
                    identity, body.field, body.value, budget_ms=body.scheduleBudgetMs
                )
            }
        return {"outcome": await app.state.ctl.command(identity, body.field, body.value)}

    @app.post("/api/devices/{identity}/scheduled-command")
    async def scheduled_command(identity: str, body: ScheduledCommand):
        if not body.power:
            raise HTTPException(422, "invalidInput")
        actions: list[tuple[str, object]] = [("power", True), ("mode", body.settings.mode)]
        if body.settings.field is not None:
            actions.append((body.settings.field, body.settings.value))
        return {"outcome": await app.state.ctl.execute_commands(identity, actions, budget_ms=body.budgetMs)}

    @app.get("/api/devices/{identity}/history")
    async def history(identity):
        return {"samples": app.state.ctl.history(identity)}

    @app.delete("/api/devices/{identity}", status_code=204, response_class=Response)
    async def forget(identity):
        await app.state.ctl.remove(identity)
        return Response(status_code=204)

    return app

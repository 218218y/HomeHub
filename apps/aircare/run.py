import argparse
import asyncio
import hmac
import os
import re
import secrets
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pywintypes
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from local_home.navigation import home_redirect, shortcut_frame_ancestor
from local_home.supervision import Worker, serve_managed, service_health, stop_workers
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictBool, StrictInt, field_validator

from devices import DeviceError, Devices, Vault
from miot import ConnectionFailure, IdentityMismatch, UnsupportedModel, local_address
from xiaomi_cloud import CloudError, REGIONS
from xiaomi_import import XiaomiImport


VERSION = "0.3.2"
PORT = 38738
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


class XiaomiRegion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    region: str = Field(min_length=2, max_length=2)

    @field_validator("region")
    @classmethod
    def valid_region(cls, value):
        if value not in REGIONS:
            raise ValueError("Invalid Xiaomi region")
        return value


class XiaomiPassword(XiaomiRegion):
    username: SecretStr
    password: SecretStr

    @field_validator("username")
    @classmethod
    def valid_username(cls, value):
        if not re.fullmatch(r"[A-Za-z0-9@.+_\-]{1,256}", value.get_secret_value()):
            raise ValueError("Invalid username")
        return value

    @field_validator("username", "password")
    @classmethod
    def valid_secret(cls, value):
        text = value.get_secret_value()
        if not 1 <= len(text) <= 256 or any(ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF for char in text):
            raise ValueError("Invalid credential")
        return value


class XiaomiCaptcha(BaseModel):
    model_config = ConfigDict(extra="forbid")
    challenge: StrictInt = Field(ge=1, le=4)
    code: SecretStr

    @field_validator("code")
    @classmethod
    def valid_code(cls, value):
        if not re.fullmatch(r"[A-Za-z0-9]{1,32}", value.get_secret_value()):
            raise ValueError("Invalid CAPTCHA")
        return value


class XiaomiEmailCode(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: SecretStr

    @field_validator("code")
    @classmethod
    def valid_code(cls, value):
        if not re.fullmatch(r"[0-9]{6}", value.get_secret_value()):
            raise ValueError("Invalid email verification code")
        return value


class XiaomiSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    keys: list[str] = Field(min_length=1, max_length=16)

    @field_validator("keys")
    @classmethod
    def valid_keys(cls, values):
        if len(values) != len(set(values)) or any(not re.fullmatch(r"[a-f0-9]{24}", key) for key in values):
            raise ValueError("Invalid device selection")
        return values


def create_app(port, database, credentials, *, preflight=False, web=WEB, device_factory=Devices, import_factory=XiaomiImport):
    host = f"127.0.0.1:{port}"
    origin = "http://" + host
    session = secrets.token_urlsafe(32)

    @asynccontextmanager
    async def lifespan(app):
        ctl = device_factory(database, Vault(credentials))
        app.state.ctl = ctl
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
            if (headers.get("x-aircare-client") != "web" or headers.get("sec-fetch-site", "same-origin") != "same-origin" or
                    request.method not in {"GET", "HEAD"} and headers.get("origin") != origin):
                return Response(status_code=403)
            size = headers.get("content-length", "0")
            if headers.get("transfer-encoding") or not re.fullmatch(r"[0-9]{1,5}", size) or int(size) > 4096:
                return Response(status_code=413)
        reply = await call_next(request)
        reply.headers.update({"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
                              "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
                              f"img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors {shortcut_frame_ancestor(request)}; form-action 'self'"})
        return reply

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
        return JSONResponse({"service": "aircare", "version": VERSION, "preflight": preflight, "processId": os.getpid(), **result},
                            200 if result["running"] else 503)

    @app.get("/api/devices")
    async def overview(viewing: str | None = None):
        return {"devices": app.state.ctl.overview(viewing)}

    def xiaomi_view(flow):
        return flow.public(app.state.ctl) if flow is not None else None

    @app.get("/api/xiaomi")
    async def xiaomi_current():
        return {"attempt": xiaomi_view(app.state.xiaomi.flow)}

    @app.post("/api/xiaomi", status_code=202)
    async def xiaomi_start(body: XiaomiRegion):
        return xiaomi_view(app.state.xiaomi.start(body.region))

    @app.post("/api/xiaomi/password", status_code=202)
    async def xiaomi_password(body: XiaomiPassword):
        return xiaomi_view(app.state.xiaomi.start(body.region, username=body.username.get_secret_value(),
                                                 password=body.password.get_secret_value()))

    @app.get("/api/xiaomi/{flow_id}/captcha/{challenge}")
    async def xiaomi_captcha_image(flow_id: str, challenge: int):
        flow = app.state.xiaomi.get(flow_id)
        login = flow.password_login
        if flow.phase != "captcha" or login is None or login.challenge != challenge or login.captcha is None:
            raise CloudError("xiaomiNoAttempt")
        return Response(login.captcha, media_type=login.captcha_type)

    @app.post("/api/xiaomi/{flow_id}/captcha", status_code=202)
    async def xiaomi_captcha_answer(flow_id: str, body: XiaomiCaptcha):
        return xiaomi_view(app.state.xiaomi.answer_captcha(flow_id, body.challenge, body.code.get_secret_value()))

    @app.post("/api/xiaomi/{flow_id}/email/send", status_code=202)
    async def xiaomi_email_send(flow_id: str):
        return xiaomi_view(app.state.xiaomi.send_email(flow_id))

    @app.post("/api/xiaomi/{flow_id}/email/verify", status_code=202)
    async def xiaomi_email_verify(flow_id: str, body: XiaomiEmailCode):
        return xiaomi_view(app.state.xiaomi.answer_email(flow_id, body.code.get_secret_value()))

    @app.get("/api/xiaomi/{flow_id}/qr")
    async def xiaomi_qr(flow_id: str):
        flow = app.state.xiaomi.get(flow_id)
        if flow.phase != "qr" or flow.login is None:
            raise CloudError("xiaomiNoAttempt")
        return Response(flow.login.qr, media_type="image/png")

    @app.delete("/api/xiaomi/{flow_id}", status_code=204, response_class=Response)
    async def xiaomi_disconnect(flow_id: str):
        await app.state.xiaomi.stop(flow_id)
        return Response(status_code=204)

    @app.post("/api/xiaomi/{flow_id}/refresh", status_code=202)
    async def xiaomi_refresh(flow_id: str):
        return xiaomi_view(app.state.xiaomi.refresh(flow_id))

    @app.post("/api/xiaomi/{flow_id}/import", status_code=202)
    async def xiaomi_enroll(flow_id: str, body: XiaomiSelection):
        return xiaomi_view(app.state.xiaomi.import_selected(flow_id, body.keys))

    async def enroll(body, expected=None):
        try:
            return await app.state.ctl.add(body.ip, bytes.fromhex(body.token.get_secret_value()), body.name, body.room, expected)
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
        return {"outcome": await app.state.ctl.command(identity, body.field, body.value)}

    @app.get("/api/devices/{identity}/history")
    async def history(identity):
        return {"samples": app.state.ctl.history(identity)}

    @app.delete("/api/devices/{identity}", status_code=204, response_class=Response)
    async def forget(identity):
        await app.state.ctl.remove(identity)
        return Response(status_code=204)

    return app


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data", type=Path)
    parser.add_argument("--credentials", type=Path, help="Explicit directory for the DPAPI token vault")
    parser.add_argument("--pilot", action="store_true")
    args = parser.parse_args(argv)
    if args.credentials is not None and (args.pilot or args.data is None
                                         or not args.credentials.is_absolute() or not args.data.is_absolute()):
        parser.error("--credentials requires a separate explicit --data directory and absolute paths outside pilot mode")
    base = Path(os.environ["LOCALAPPDATA"])
    state = base / "HomeHub-AirCare" if args.pilot else Path(os.environ.get("HOMEHUB_DATA", base / "HomeHub"))
    data = args.data or state / "data"
    credentials = args.credentials or state / "aircare-credentials"
    app = create_app(args.port, data / "aircare.sqlite3", credentials,
                     preflight=os.environ.get("HOMEHUB_PREFLIGHT") == "1")
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=args.port, access_log=False, proxy_headers=False))
    asyncio.run(serve_managed(server))


if __name__ == "__main__":
    main()

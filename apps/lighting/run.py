import argparse
import asyncio
import hmac
import json
import logging
import os
import re
import secrets
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path
from time import monotonic

import uvicorn
from local_home.backup import backup_database
from local_home.navigation import home_redirect
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from local_home.supervision import serve_managed, service_health
from pydantic import BaseModel, ConfigDict, Field

import lan
from application import add_controls, service_lifespan
from control import Controller
from hardware_ownership import hold_hardware

PORT = 38734
VERSION = "0.2.1"
STATIC = Path(__file__).resolve().parent / ("web" if getattr(sys, "frozen", False) else "build/web")
COOKIE = "yeelight_diagnostics"
API = "/api/lighting"


class Scan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    address: str | None = Field(default=None, max_length=15)


def create_app(port=PORT, data=None, *, preflight=False, web_directory=STATIC, cookie=COOKIE,
               controller_factory=Controller, hardware_guard=hold_hardware):
    data = data or Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "YeelightDiagnostics" / "lighting.sqlite3"
    app = FastAPI(title="Local Lighting", docs_url=None, redoc_url=None, openapi_url=None,
                  lifespan=service_lifespan(data, preflight=preflight, controller_factory=controller_factory,
                                            hardware_guard=hardware_guard))
    host = f"127.0.0.1:{port}"
    origin = "http://" + host
    session = secrets.token_urlsafe(32)
    lock = asyncio.Lock()
    last_scan = -float("inf")

    @app.middleware("http")
    async def protect(request: Request, next_handler):
        headers = request.headers
        if headers.get("host") != host or headers.get("origin", origin) != origin:
            return Response(status_code=403)
        if preflight and (request.method != "GET" or request.url.path != "/health"):
            return Response(status_code=403)
        if request.url.path.startswith(API + "/") or request.url.path == "/openapi.json":
            token = request.cookies.get(cookie, "")
            if not hmac.compare_digest(token.encode(), session.encode()):
                return JSONResponse({"detail": "יש לרענן את דף התאורה"}, 401)
            if ((request.method not in {"GET", "HEAD"} and headers.get("origin") != origin) or
                    headers.get("x-lighting-client") != "web" or
                    headers.get("sec-fetch-site", "same-origin") != "same-origin"):
                return Response(status_code=403)
            length = headers.get("content-length", "0")
            if (not length.isascii() or not length.isdecimal() or len(length) > 6 or int(length) > 256 * 1024
                    or headers.get("transfer-encoding")):
                return Response(status_code=413)
        response = await next_handler(request)
        response.headers.update({
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
                                       f"connect-src 'self' ws://{host}; style-src-attr 'unsafe-inline'; "
                                       "manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            "Cross-Origin-Resource-Policy": "same-origin",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        })
        return response

    @app.get("/")
    async def page():
        result = FileResponse(web_directory / "index.html")
        result.set_cookie(cookie, session, path="/", httponly=True, samesite="strict")
        return result

    app.add_api_route("/home", home_redirect, methods=["GET", "HEAD"], include_in_schema=False)

    @app.get("/health")
    async def health():
        health = service_health(app.state.store, app.state.workers)
        return JSONResponse({"service": "lighting-diagnostics", "version": VERSION,
                             **health, "preflight": preflight, "online": app.state.controller.online,
                             "websocket_clients": len(app.state.controller.events)},
                            status_code=200 if health["running"] else 503)

    @app.get("/assets/{name}", include_in_schema=False)
    async def asset(name: str):
        if not re.fullmatch(r"[\w-]+\.(?:js|css|svg)", name, re.ASCII):
            raise HTTPException(404)
        path = web_directory / "assets" / name
        if not path.is_file():
            raise HTTPException(404)
        return FileResponse(path)

    @app.get("/lighting.webmanifest", include_in_schema=False)
    async def manifest():
        return FileResponse(web_directory / "lighting.webmanifest", media_type="application/manifest+json")

    @app.get("/lamp.svg", include_in_schema=False)
    async def icon():
        return FileResponse(web_directory / "lamp.svg", media_type="image/svg+xml")

    @app.get("/openapi.json", include_in_schema=False)
    async def schema():
        return app.openapi()

    @app.post(API + "/discovery")
    async def scan(body: Scan):
        nonlocal last_scan
        try:
            address = lan.local_ipv4(body.address) if body.address is not None else None
        except ValueError as error:
            raise HTTPException(422, "יש להזין כתובת IPv4 פרטית תקינה") from error
        if lock.locked() or monotonic() - last_scan < 2:
            raise HTTPException(429, "המתינו מספר שניות ונסו שוב")
        async with lock:
            last_scan = monotonic()
            result = await app.state.controller.identify(address)
            app.state.controller.wake.set()
            return result

    if not preflight:
        add_controls(app, API, origin, cookie, session)
    return app


async def diagnostic(args):
    with hold_hardware():
        if not args.verify_brightness:
            return await lan.diagnose(args.ip, expected_id=args.expect_id)
        devices, _, _ = await lan.discover(args.ip)
        device = devices.get(args.verify_brightness.lower())
        if not device:
            raise ValueError("המזהה לא זוהה בתשובת UDP עדכנית. לא נשלחה פקודת שינוי.")
        return {"id": device.id, "ip": device.ip, "model": device.model,
                "brightness_test": await lan.test_brightness(device)}


async def power_preflight(address, identity):
    from coordinated_power import verified_power_connection

    async with verified_power_connection(address, identity) as (_, power):
        return {"vendorRef": identity, "mainPower": power}


def main():
    if sys.argv[1:] == ["--homehub-plan"]:
        from cluster_plan import plan, plan_from_stdin

        raise SystemExit(plan_from_stdin(plan))
    if "--service" in sys.argv:
        from windows_service import dispatch
        dispatch(create_app, PORT)
        return
    parser = argparse.ArgumentParser(description="Local Yeelight diagnostics")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data", type=Path, help="Path to the lighting SQLite database")
    parser.add_argument("--background", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--diagnose", action="store_true", help="Print a hardware report as JSON")
    parser.add_argument("--ip", help="Probe one private IPv4 address")
    parser.add_argument("--expect-id", metavar="DEVICE_ID",
                        help="Require a confirmed Yeelight identity for a read-only diagnostic")
    parser.add_argument("--verify-brightness", metavar="DEVICE_ID",
                        help="Temporarily adjust brightness on the identified lamp and verify restoration")
    parser.add_argument("--backup-to", type=Path, help="Write an integrity-checked snapshot of the database and exit")
    parser.add_argument("--homehub-observe", nargs=2, metavar=("DEVICE_ID", "ADDRESS"), help=argparse.SUPPRESS)
    parser.add_argument("--homehub-power-preflight", nargs=2, metavar=("DEVICE_ID", "ADDRESS"), help=argparse.SUPPRESS)
    parser.add_argument("--homehub-power-dispatch", nargs=3, metavar=("CATALOG_ID", "DEVICE_ID", "ADDRESS"),
                        help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.homehub_power_dispatch:
        if len(sys.argv) != 5 or sys.stdin.isatty():
            parser.error("Lighting dispatch requires an isolated coordinator pipe")
        from coordinated_power import verified_power_connection
        from power_execution import CONNECTION_ERRORS, PowerProject, UUID, matches

        async def dispatch(project, device, identity, address):
            async with verified_power_connection(address, identity) as (wire, _):
                return await project.execute(wire, device, identity)

        device, identity, address = args.homehub_power_dispatch
        try:
            payload = sys.stdin.buffer.read(16 * 1024 + 1)
            if len(payload) > 16 * 1024 or not matches(UUID, device, 36):
                raise ValueError("Invalid Lighting dispatch request.")
            project = PowerProject.configured(json.loads(payload))
            print(asyncio.run(dispatch(project, device, identity, address)))
        except (*CONNECTION_ERRORS, *lan.ERRORS, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            parser.exit(2, "Lighting dispatch was unavailable.\n")
        return
    if args.homehub_power_preflight:
        if len(sys.argv) != 4:
            parser.error("Lighting power preflight must run by itself")
        identity, address = args.homehub_power_preflight
        try:
            print(json.dumps(asyncio.run(power_preflight(address, identity))))
        except (*lan.ERRORS, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            parser.exit(2, "Lighting identity or main channel readback was not verified.\n")
        return
    if args.homehub_observe:
        if args.diagnose or args.ip or args.expect_id or args.verify_brightness or args.backup_to:
            parser.error("Device observation must run by itself")
        identity, address = args.homehub_observe
        try:
            with hold_hardware():
                print(json.dumps(asyncio.run(lan.observe(address, identity))))
        except (*lan.ERRORS, RuntimeError):
            parser.exit(2, "Lighting identity or readback was not verified.\n")
        return
    if args.expect_id is not None and (not args.diagnose or not args.ip or
                                       args.verify_brightness is not None or args.backup_to is not None):
        parser.error("--expect-id requires --diagnose and --ip and is only valid for the read-only diagnostic")
    if args.backup_to:
        source = args.data or Path(os.environ["LOCALAPPDATA"]) / "YeelightDiagnostics" / "lighting.sqlite3"
        backup_database(source, args.backup_to)
        return
    if args.diagnose or args.verify_brightness:
        if args.verify_brightness and not args.ip:
            parser.error("--verify-brightness requires --ip and a device ID from a recent diagnostic")
        try:
            report = asyncio.run(diagnostic(args))
        except lan.ERRORS as error:
            parser.exit(2, f"{error}\n")
        print(json.dumps(report, ensure_ascii=True, indent=2))
    else:
        if args.ip:
            parser.error("--ip requires --diagnose or --verify-brightness")
        settings = {}
        if args.background:
            directory = Path(os.environ["LOCALAPPDATA"]) / "YeelightDiagnostics"
            directory.mkdir(parents=True, exist_ok=True)
            handler = RotatingFileHandler(directory / "startup.log", maxBytes=262144, backupCount=1, encoding="utf-8")
            logging.basicConfig(level=logging.INFO, handlers=[handler])
            settings = {"log_config": None}
        preflight = os.environ.get("HOMEHUB_PREFLIGHT") == "1"
        config = uvicorn.Config(create_app(args.port, args.data, preflight=preflight),
                                host="127.0.0.1", port=args.port, proxy_headers=False, access_log=False,
                                timeout_keep_alive=5, timeout_graceful_shutdown=10, limit_concurrency=32,
                                ws_max_size=2048, **settings)
        asyncio.run(serve_managed(uvicorn.Server(config)), loop_factory=config.get_loop_factory())


if __name__ == "__main__":
    main()

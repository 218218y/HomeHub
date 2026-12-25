"""Who may call the service, and the headers of every answer."""

import sqlite3

from fastapi import Request
from fastapi.responses import JSONResponse

from control import DeviceError
from local_home.navigation import shortcut_frame_ancestor
from local_home.web_assets import cache_control


def register_boundary(app, port, *, preflight):
    authority = f"127.0.0.1:{port}"
    origin = f"http://{authority}"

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
        response.headers["Cache-Control"] = cache_control(request.url.path, response.status_code)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            f"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors {shortcut_frame_ancestor(request)}; form-action 'self'"
        )
        return response


def register_refusals(app):
    @app.exception_handler(DeviceError)
    async def unavailable(request: Request, error: DeviceError):
        return JSONResponse({"detail": error.code}, status_code=error.status)

    @app.exception_handler(sqlite3.Error)
    async def storage_unavailable(request: Request, error: sqlite3.Error):
        app.state.control.storage_failed()
        return JSONResponse({"detail": "storage_unavailable"}, status_code=503)

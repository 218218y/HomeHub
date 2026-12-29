"""Who may call the service, and the headers of every answer."""

import sqlite3

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.base import RequestResponseEndpoint

from control import DeviceError
from local_home.refusals import NOT_DISPATCHED, mark_unreadable_requests
from local_home.web_assets import cache_control


def register_boundary(app: FastAPI, port: int, *, preflight: bool) -> None:
    authority = f"127.0.0.1:{port}"
    origin = f"http://{authority}"

    @app.middleware("http")
    async def protect(request: Request, call_next: RequestResponseEndpoint) -> Response:
        headers = request.headers
        api = request.url.path.startswith("/api/")
        if headers.get("host") != authority:
            return JSONResponse({"detail": "host"}, status_code=403, headers=NOT_DISPATCHED)
        if preflight and (request.url.path != "/health" or request.method != "GET"):
            return JSONResponse({"detail": "preflight"}, status_code=403, headers=NOT_DISPATCHED)
        if api and (
            headers.get("origin") not in {None, origin}
            or headers.get("sec-fetch-site") not in {None, "same-origin", "none"}
        ):
            return JSONResponse({"detail": "origin"}, status_code=403, headers=NOT_DISPATCHED)
        if request.method not in {"GET", "HEAD"}:
            if not api or headers.get("origin") != origin or headers.get("x-switcher-client") != "web":
                return JSONResponse({"detail": "origin"}, status_code=403, headers=NOT_DISPATCHED)
            if headers.get("content-type", "").split(";")[0] != "application/json":
                return JSONResponse({"detail": "json_required"}, status_code=415, headers=NOT_DISPATCHED)
            length = headers.get("content-length", "")
            limit = 32000 if request.url.path == "/api/backup" else 4096
            if (
                not length.isascii()
                or not length.isdecimal()
                or len(length) > 5
                or int(length) > limit
                or "transfer-encoding" in headers
            ):
                return JSONResponse({"detail": "body_size"}, status_code=413, headers=NOT_DISPATCHED)
        response = await call_next(request)
        response.headers["Cache-Control"] = cache_control(request.url.path, response.status_code)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        )
        return response


def register_refusals(app: FastAPI) -> None:
    mark_unreadable_requests(app)

    @app.exception_handler(DeviceError)
    async def unavailable(request: Request, error: DeviceError) -> Response:
        # A command answers with an outcome from the moment it is written, so an error below 500 is a refusal before it.
        return JSONResponse({"detail": error.code}, error.status, NOT_DISPATCHED if error.status < 500 else None)

    @app.exception_handler(sqlite3.Error)
    async def storage_unavailable(request: Request, error: sqlite3.Error) -> Response:
        app.state.control.storage_failed()
        return JSONResponse({"detail": "storage_unavailable"}, status_code=503)

"""Who may call the service, and the headers of every answer."""

import hmac
import re

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from starlette.middleware.base import RequestResponseEndpoint

from local_home.refusals import NOT_DISPATCHED
from local_home.web_assets import cache_control
from registry import DeviceError
from xiaomi_cloud import CloudError


def register_refusals(app: FastAPI) -> None:
    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, _error: RequestValidationError) -> Response:
        return JSONResponse({"detail": "invalidInput"}, 422, NOT_DISPATCHED)

    @app.exception_handler(DeviceError)
    async def device_error(_request: Request, error: DeviceError) -> Response:
        return JSONResponse({"detail": error.code}, 404 if error.code == "notFound" else 409, NOT_DISPATCHED)

    @app.exception_handler(CloudError)
    async def xiaomi_error(_request: Request, error: CloudError) -> Response:
        return JSONResponse({"detail": error.code}, 404 if error.code == "xiaomiNoAttempt" else 409, NOT_DISPATCHED)


def register_boundary(app: FastAPI, port: int, cookie: str, session: str, *, preflight: bool) -> None:
    host = f"127.0.0.1:{port}"
    origin = "http://" + host

    @app.middleware("http")
    async def boundary(request: Request, call_next: RequestResponseEndpoint) -> Response:
        headers = request.headers
        path = request.url.path
        if headers.get("host") != host or headers.get("origin", origin) != origin:
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if preflight and (path != "/health" or request.method != "GET"):
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if path.startswith("/api/"):
            if not hmac.compare_digest(request.cookies.get(cookie, "").encode(), session.encode()):
                return JSONResponse({"detail": "sessionExpired"}, 401, NOT_DISPATCHED)
            if (
                headers.get("x-aircare-client") != "web"
                or headers.get("sec-fetch-site", "same-origin") != "same-origin"
                or request.method not in {"GET", "HEAD"}
                and headers.get("origin") != origin
            ):
                return Response(status_code=403, headers=NOT_DISPATCHED)
            size = headers.get("content-length", "0")
            if headers.get("transfer-encoding") or not re.fullmatch(r"[0-9]{1,5}", size) or int(size) > 4096:
                return Response(status_code=413, headers=NOT_DISPATCHED)
        reply = await call_next(request)
        reply.headers.update(
            {
                "Cache-Control": cache_control(request.url.path, reply.status_code),
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; "
                "img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            }
        )
        return reply

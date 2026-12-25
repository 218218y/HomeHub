"""Who may call the service, and the headers of every answer."""

import hmac
import re

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response

from devices import DeviceError
from local_home.navigation import shortcut_frame_ancestor
from local_home.web_assets import cache_control
from xiaomi_cloud import CloudError


def register_refusals(app):
    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, _error):
        return JSONResponse({"detail": "invalidInput"}, 422)

    @app.exception_handler(DeviceError)
    async def device_error(_request, error):
        return JSONResponse({"detail": error.code}, 404 if error.code == "notFound" else 409)

    @app.exception_handler(CloudError)
    async def xiaomi_error(_request, error):
        return JSONResponse({"detail": error.code}, 404 if error.code == "xiaomiNoAttempt" else 409)


def register_boundary(app, port, cookie, session, *, preflight):
    host = f"127.0.0.1:{port}"
    origin = "http://" + host

    @app.middleware("http")
    async def boundary(request: Request, call_next):
        headers = request.headers
        path = request.url.path
        if headers.get("host") != host or headers.get("origin", origin) != origin:
            return Response(status_code=403)
        if preflight and (path != "/health" or request.method != "GET"):
            return Response(status_code=403)
        if path.startswith("/api/"):
            if not hmac.compare_digest(request.cookies.get(cookie, "").encode(), session.encode()):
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
                "Cache-Control": cache_control(request.url.path, reply.status_code),
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; "
                f"img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors {shortcut_frame_ancestor(request)}; form-action 'self'",
            }
        )
        return reply

"""Who may call the service, and the headers of every answer."""

import hmac
import secrets
from collections.abc import Mapping
from time import monotonic

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.base import RequestResponseEndpoint

from local_home.errors import Conflict, Invalid, NotFound
from local_home.refusals import NOT_DISPATCHED, register_refusals as register_shared_refusals
from local_home.web_assets import cache_control

from .models import InvalidAction

COOKIE = "tadiran_climate_session"


def _equal(candidate: str | None, expected: str | None) -> bool:
    return bool(candidate and expected and hmac.compare_digest(candidate.encode(), expected.encode()))


class Access:
    """The one address that is served, and the two ways to be recognized: the page's cookie or a script's key."""

    def __init__(self, port: int, api_key: str | None) -> None:
        self.host = f"127.0.0.1:{port}"
        self.origin = "http://" + self.host
        self.session = secrets.token_urlsafe(32)
        self._bearer = f"Bearer {api_key}" if api_key else None

    def script(self, headers: Mapping[str, str]) -> bool:
        return _equal(headers.get("authorization"), self._bearer)

    def authorized(self, headers: Mapping[str, str], cookies: Mapping[str, str]) -> bool:
        return _equal(cookies.get(COOKIE), self.session) or self.script(headers)


def register_boundary(app: FastAPI, access: Access, *, preflight: bool) -> None:
    limits: dict[str, list[float]] = {}

    @app.middleware("http")
    async def protect(request: Request, call_next: RequestResponseEndpoint) -> Response:
        if request.headers.get("host") != access.host:
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if preflight and (request.method != "GET" or request.url.path != "/health/homehub"):
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if request.url.path.startswith("/api/") or request.url.path == "/openapi.json":
            if not access.authorized(request.headers, request.cookies):
                return JSONResponse({"detail": "יש לפתוח מחדש את דף האפליקציה"}, 401, NOT_DISPATCHED)
            if request.method not in ("GET", "HEAD"):
                supplied_origin = request.headers.get("origin")
                if (supplied_origin and supplied_origin != access.origin) or (
                    not access.script(request.headers)
                    and (supplied_origin != access.origin or request.headers.get("x-climate-client") != "web")
                ):
                    return JSONResponse({"detail": "מקור הבקשה אינו מורשה"}, 403, NOT_DISPATCHED)
                length = request.headers.get("content-length", "0")
                if not length.isdecimal() or int(length) > 512 * 1024 or request.headers.get("transfer-encoding"):
                    return Response(status_code=413, headers=NOT_DISPATCHED)
                now = monotonic()
                key = "discovery" if request.url.path == "/api/discovery" else "control"
                span, cap = (15, 3) if key == "discovery" else (10, 40)
                recent = [stamp for stamp in limits.get(key, []) if now - stamp < span]
                if len(recent) >= cap:
                    return JSONResponse({"detail": "יותר מדי בקשות. נסו בעוד מספר שניות."}, 429, NOT_DISPATCHED)
                limits[key] = [*recent, now]
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "same-origin"
        if request.url.path.startswith("/api/") or request.url.path == "/" or request.url.path.endswith(".woff2"):
            response.headers["Cache-Control"] = cache_control(request.url.path, response.status_code)
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
            f"connect-src 'self' ws://{access.host}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
        )
        return response


def register_refusals(app: FastAPI) -> None:
    register_shared_refusals(app, {InvalidAction: 422, Invalid: 422, NotFound: 404, Conflict: 409})

    # Any other ValueError may come from code that had already started a command.
    @app.exception_handler(ValueError)
    async def invalid_value(_request: Request, error: ValueError) -> Response:
        return JSONResponse({"detail": str(error)}, 422)

"""Who may call the service, and the headers of every answer."""

import hmac
import secrets
from collections.abc import Mapping

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.base import RequestResponseEndpoint

from local_home.refusals import NOT_DISPATCHED
from local_home.web_assets import cache_control


class Access:
    """The one address that is served, and the cookie that the page received from it."""

    def __init__(self, port: int, cookie: str) -> None:
        self.host = f"127.0.0.1:{port}"
        self.origin = "http://" + self.host
        self.cookie = cookie
        self.session = secrets.token_urlsafe(32)

    def recognizes(self, cookies: Mapping[str, str]) -> bool:
        return hmac.compare_digest(cookies.get(self.cookie, "").encode(), self.session.encode())


def register_boundary(app: FastAPI, api: str, access: Access, *, preflight: bool) -> None:
    @app.middleware("http")
    async def protect(request: Request, next_handler: RequestResponseEndpoint) -> Response:
        headers = request.headers
        if headers.get("host") != access.host or headers.get("origin", access.origin) != access.origin:
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if preflight and (request.method != "GET" or request.url.path != "/health"):
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if request.url.path.startswith(api + "/") or request.url.path == "/openapi.json":
            if not access.recognizes(request.cookies):
                return JSONResponse({"detail": "יש לרענן את דף התאורה"}, 401, NOT_DISPATCHED)
            if (
                (request.method not in {"GET", "HEAD"} and headers.get("origin") != access.origin)
                or headers.get("x-lighting-client") != "web"
                or headers.get("sec-fetch-site", "same-origin") != "same-origin"
            ):
                return Response(status_code=403, headers=NOT_DISPATCHED)
            length = headers.get("content-length", "0")
            if (
                not length.isascii()
                or not length.isdecimal()
                or len(length) > 6
                or int(length) > 256 * 1024
                or headers.get("transfer-encoding")
            ):
                return Response(status_code=413, headers=NOT_DISPATCHED)
        response = await next_handler(request)
        response.headers.update(
            {
                "Cache-Control": cache_control(request.url.path, response.status_code),
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; "
                f"connect-src 'self' ws://{access.host}; style-src-attr 'unsafe-inline'; "
                f"manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
                "Cross-Origin-Resource-Policy": "same-origin",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            }
        )
        return response

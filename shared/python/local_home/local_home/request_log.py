"""One line for every action, in the format of docs/activity-log.md.

Platform reads the lines from standard output, adds the time and the component, and owns the only
file. Messages of exceptions stay out of it: they can hold addresses and names.
"""

import json
import logging
import os
import re
import sys
from contextlib import suppress
from contextvars import ContextVar
from time import monotonic
from uuid import uuid4

HEADER = "x-homehub-request"
_IDENTIFIER = re.compile(r"[a-f0-9]{32}")
_WORD = re.compile(r"[a-z]{1,24}(?:-[a-z]{1,24}){0,3}|v[0-9]")
_current: ContextVar[str | None] = ContextVar("homehub_request", default=None)


def route_name(path):
    """Keep fixed route words only: an identifier, a name or a ticket in the path is replaced."""
    words = path.split("/")[1:11]
    return ("/" + "/".join(word if not word or _WORD.fullmatch(word) else ":id" for word in words))[:100]


def log_activity(action, code, *, level="info", request=None, run=None, ms=None):
    if os.environ.get("HOMEHUB_LOG") != "1" or sys.stdout is None:
        return
    fields = {
        "level": level,
        "action": action,
        "code": code,
        "request": request or _current.get(),
        "run": run,
        "ms": ms,
    }
    line = json.dumps({name: value for name, value in fields.items() if value is not None})
    # The log is never a reason to stop: without a reader the line is lost.
    with suppress(OSError, ValueError):
        print("homehub-log " + line, flush=True)


class RequestLog:
    """Outermost ASGI layer. An action, unlike a read, gets one line and an ID."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] in {"GET", "HEAD", "OPTIONS"}:
            return await self.app(scope, receive, send)
        given = dict(scope["headers"]).get(HEADER.encode(), b"").decode("latin-1")
        request = given if _IDENTIFIER.fullmatch(given) else uuid4().hex
        started, status = monotonic(), None

        async def answer(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                message = {**message, "headers": [*message.get("headers", ()), (HEADER.encode(), request.encode())]}
            await send(message)

        token = _current.set(request)
        try:
            await self.app(scope, receive, answer)
        finally:
            _current.reset(token)
            code = "aborted" if status is None else f"http{status}"
            level = "error" if status is None or status >= 500 else "warn" if status >= 400 else "info"
            log_activity(
                f"{scope['method']} {route_name(scope['path'])}",
                code,
                level=level,
                request=request,
                ms=round((monotonic() - started) * 1000),
            )


class _ActivityHandler(logging.Handler):
    def emit(self, record):
        kind = record.exc_info[0].__name__ if record.exc_info and record.exc_info[0] else record.levelname.lower()
        log_activity(
            "log." + re.sub(r"[^A-Za-z0-9._-]", "_", record.name)[:80],
            re.sub(r"[^A-Za-z0-9]", "", kind)[:60],
            level="error" if record.levelno >= logging.ERROR else "warn",
        )


def report_warnings():
    """Warnings and errors of every library reach the activity log by name and kind."""
    root = logging.getLogger()
    # The default configuration of uvicorn keeps the records of the server from the root logger.
    logging.getLogger("uvicorn").propagate = True
    if not any(isinstance(handler, _ActivityHandler) for handler in root.handlers):
        root.addHandler(_ActivityHandler(logging.WARNING))

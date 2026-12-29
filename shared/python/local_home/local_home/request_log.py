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
from traceback import walk_tb
from uuid import uuid4

from starlette.types import ASGIApp, Message, Receive, Scope, Send

HEADER = "x-homehub-request"
_IDENTIFIER = re.compile(r"[a-f0-9]{32}")
_WORD = re.compile(r"[a-z]{1,24}(?:-[a-z]{1,24}){0,3}|v[0-9]")
_current: ContextVar[str | None] = ContextVar("homehub_request", default=None)


def route_name(path: str) -> str:
    """Keep fixed route words only: an identifier, a name or a ticket in the path is replaced."""
    words = path.split("/")[1:11]
    return ("/" + "/".join(word if not word or _WORD.fullmatch(word) else ":id" for word in words))[:100]


def log_activity(
    action: str,
    code: str,
    *,
    level: str = "info",
    request: str | None = None,
    run: str | None = None,
    ms: int | None = None,
    where: str | None = None,
) -> None:
    if os.environ.get("HOMEHUB_LOG") != "1" or sys.stdout is None:
        return
    fields = {
        "level": level,
        "action": action,
        "code": code,
        "request": request or _current.get(),
        "run": run,
        "ms": ms,
        "where": where,
    }
    line = json.dumps({name: value for name, value in fields.items() if value is not None})
    # The log is never a reason to stop: without a reader the line is lost.
    with suppress(OSError, ValueError):
        print("homehub-log " + line, flush=True)


class RequestLog:
    """Outermost ASGI layer. An action, unlike a read, gets one line and an ID."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] in {"GET", "HEAD", "OPTIONS"}:
            return await self.app(scope, receive, send)
        given = dict(scope["headers"]).get(HEADER.encode(), b"").decode("latin-1")
        request = given if _IDENTIFIER.fullmatch(given) else uuid4().hex
        started, status = monotonic(), None

        async def answer(message: Message) -> None:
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


def _kind(error: BaseException) -> str:
    # Windows tells a busy file from a refused socket by number only; the class is the same.
    number = getattr(error, "winerror", None) or error.errno if isinstance(error, OSError) else None
    name = re.sub(r"[^A-Za-z0-9]", "", type(error).__name__)[:50]
    return f"{name}.{number}" if isinstance(number, int) and number > 0 else name


def _where(error: BaseException) -> str | None:
    """The deepest line outside the standard library: names of code only, never a value."""
    found = None
    for frame, line in walk_tb(error.__traceback__):
        module = frame.f_globals.get("__name__") or ""
        if module.partition(".")[0] not in sys.stdlib_module_names:
            found = f"{module}.{frame.f_code.co_name}:{line}"
    return found and re.sub(r"[^A-Za-z0-9._:]", "_", found)[-100:].lstrip("._0123456789")


class _ActivityHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        error = record.exc_info[1] if record.exc_info else None
        log_activity(
            getattr(record, "activity", None) or "log." + re.sub(r"[^A-Za-z0-9._-]", "_", record.name)[:80],
            _kind(error) if error else record.levelname.lower(),
            level="error" if record.levelno >= logging.ERROR else "warn",
            where=_where(error) if error else None,
        )


def report_warnings() -> None:
    """Warnings and errors of every library reach the activity log by name and kind."""
    root = logging.getLogger()
    # The default configuration of uvicorn keeps the records of the server from the root logger.
    logging.getLogger("uvicorn").propagate = True
    if not any(isinstance(handler, _ActivityHandler) for handler in root.handlers):
        root.addHandler(_ActivityHandler(logging.WARNING))

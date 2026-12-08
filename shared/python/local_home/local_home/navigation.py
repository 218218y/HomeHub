import os
import re

from fastapi import Request
from fastapi.responses import RedirectResponse


def home_origin() -> str:
    raw = os.environ.get("HOMEHUB_HOME_PORT", "")
    port = int(raw) if len(raw) <= 5 and raw.isascii() and raw.isdecimal() else 38732
    if not 1024 <= port <= 65535:
        port = 38732
    return f"http://127.0.0.1:{port}"


def shortcut_frame_ancestor(request: Request) -> str:
    ids = request.query_params.getlist("homeShortcut")
    if (request.method == "GET" and request.url.path == "/"
            and request.headers.get("sec-fetch-dest") == "iframe"
            and request.headers.get("sec-fetch-site") == "same-site"
            and len(ids) == 1 and re.fullmatch(r"[A-Za-z0-9_:-]{1,96}", ids[0])):
        return home_origin()
    return "'none'"


def home_redirect() -> RedirectResponse:
    return RedirectResponse(home_origin() + "/", status_code=302)

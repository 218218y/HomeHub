"""The way from an application back to the home page of this computer."""

import os

from fastapi.responses import RedirectResponse


def home_origin() -> str:
    raw = os.environ.get("HOMEHUB_HOME_PORT", "")
    port = int(raw) if len(raw) <= 5 and raw.isascii() and raw.isdecimal() else 38732
    if not 1024 <= port <= 65535:
        port = 38732
    return f"http://127.0.0.1:{port}"


def home_redirect() -> RedirectResponse:
    return RedirectResponse(home_origin() + "/", status_code=302)

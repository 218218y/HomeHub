import os

from fastapi.responses import RedirectResponse


def home_redirect() -> RedirectResponse:
    raw = os.environ.get("HOMEHUB_HOME_PORT", "")
    port = int(raw) if len(raw) <= 5 and raw.isascii() and raw.isdecimal() else 38732
    if not 1024 <= port <= 65535:
        port = 38732
    return RedirectResponse(f"http://127.0.0.1:{port}/", status_code=302)

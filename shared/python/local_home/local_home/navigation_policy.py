"""Framework-independent policy for embedding a local device shortcut."""

import os
import re


def home_origin() -> str:
    raw = os.environ.get("HOMEHUB_HOME_PORT", "")
    port = int(raw) if len(raw) <= 5 and raw.isascii() and raw.isdecimal() else 38732
    if not 1024 <= port <= 65535:
        port = 38732
    return f"http://127.0.0.1:{port}"


def shortcut_frame_policy(*, method: str, path: str, destination: str | None, site: str | None, ids: list[str]) -> str:
    """Decide frame-ancestors without depending on an HTTP framework."""
    if (
        method == "GET"
        and path == "/"
        and destination == "iframe"
        and site == "same-site"
        and len(ids) == 1
        and re.fullmatch(r"[A-Za-z0-9_:-]{1,96}", ids[0])
    ):
        return home_origin()
    return "'none'"

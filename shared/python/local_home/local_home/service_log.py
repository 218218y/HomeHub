"""Where a service writes its diagnostics.

Platform keeps one log for every component (docs/activity-log.md), so a service that it started
writes no file of its own. A service that runs by itself has no other log, and keeps a file.
"""

import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path

from .request_log import report_warnings


@contextmanager
def service_log(path: Path) -> Iterator[None]:
    if os.environ.get("HOMEHUB_LOG") == "1":
        report_warnings()
        yield
        return
    root = logging.getLogger()
    handler = RotatingFileHandler(path, maxBytes=1024 * 1024, backupCount=2, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s:%(name)s:%(message)s"))
    previous = root.level
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    try:
        yield
    finally:
        root.setLevel(previous)
        root.removeHandler(handler)
        handler.close()

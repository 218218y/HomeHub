"""JSON files that this application and Platform exchange. Each side replaces a whole file at once."""

import json
import os
from time import sleep
from uuid import uuid4

LIMIT = 1024 * 1024
RETRY_AFTER = (0.02, 0.04, 0.08, 0.16)


def _when_free(operation):
    # Windows refuses a file for a moment while another process replaces, reads or scans it.
    for wait in RETRY_AFTER:
        try:
            return operation()
        except PermissionError:
            sleep(wait)
    return operation()


def read_json(path, default):
    def read():
        with path.open("rb") as stream:
            return stream.read(LIMIT + 1)

    try:
        body = _when_free(read)
    except FileNotFoundError:
        return default
    if len(body) > LIMIT:
        raise ValueError(f"{path.name} exceeds its size limit")
    return json.loads(body)


def write_json(path, value):
    draft = path.with_name(f"{uuid4()}.pending")
    try:
        with draft.open("x", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        _when_free(lambda: os.replace(draft, path))
    finally:
        draft.unlink(missing_ok=True)

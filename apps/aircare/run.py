import argparse
import asyncio
import os
from collections.abc import Sequence
from pathlib import Path

import uvicorn

from application import create_app
from local_home.supervision import serve_managed

PORT = 38738


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data", type=Path)
    parser.add_argument("--credentials", type=Path, help="Explicit directory for the DPAPI token vault")
    args = parser.parse_args(argv)
    if args.credentials is not None and (
        args.data is None or not args.credentials.is_absolute() or not args.data.is_absolute()
    ):
        parser.error("--credentials requires a separate explicit --data directory and absolute paths")
    state = Path(os.environ.get("HOMEHUB_DATA", Path(os.environ["LOCALAPPDATA"]) / "HomeHub"))
    data = args.data or state / "data"
    credentials = args.credentials or state / "aircare-credentials"
    app = create_app(
        args.port, data / "aircare.sqlite3", credentials, preflight=os.environ.get("HOMEHUB_PREFLIGHT") == "1"
    )
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=args.port, access_log=False, proxy_headers=False)
    )
    asyncio.run(serve_managed(server))


if __name__ == "__main__":
    main()

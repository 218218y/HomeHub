import argparse
import asyncio
import logging
import msvcrt
import os
from pathlib import Path

import uvicorn

from application import PORT, create_app
from local_home.service_log import service_log
from local_home.supervision import serve_managed


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data", type=Path, default=Path(os.environ["LOCALAPPDATA"]) / "SwitcherLocal")
    parser.add_argument("--homehub-preflight", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    args.data.mkdir(parents=True, exist_ok=True)
    with (args.data / "engine.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        with service_log(args.data / "service.log"):
            logging.getLogger("aioswitcher").setLevel(logging.WARNING)
            app = create_app(
                args.data / "switcher.sqlite3",
                args.port,
                os.environ.get("SWITCHER_TOKEN"),
                preflight=args.homehub_preflight or os.environ.get("HOMEHUB_PREFLIGHT") == "1",
                discovery_enabled=os.environ.get("HOMEHUB_SWITCHER_TEST") != "1",
            )
            server = uvicorn.Server(
                uvicorn.Config(
                    app,
                    host="127.0.0.1",
                    port=args.port,
                    workers=1,
                    proxy_headers=False,
                    log_config=None,
                    access_log=False,
                    ws="none",
                    timeout_graceful_shutdown=14,
                    limit_concurrency=64,
                )
            )

            def end_streams() -> None:
                app.state.stopping = True
                app.state.control.notify()

            # A Platform of before 30.12.2026 names no file, and writes this one.
            stop_file = os.environ.setdefault("HOMEHUB_STOP_FILE", str(args.data / "stop"))
            Path(stop_file).unlink(missing_ok=True)
            asyncio.run(serve_managed(server, end_streams))


if __name__ == "__main__":
    main()

import argparse
import asyncio
import logging
import msvcrt
import os
from contextlib import suppress
from logging.handlers import RotatingFileHandler
from pathlib import Path

import uvicorn

from application import PORT, create_app


async def serve(server, path):
    def stop_requested():
        try:
            return path.read_text(encoding="ascii").strip() == str(os.getpid())
        except FileNotFoundError:
            return False

    async def watch_stop():
        # Another process writes the file. Nothing in this one can signal it.
        while not stop_requested():  # noqa: ASYNC110
            await asyncio.sleep(0.4)
        server.config.app.state.stopping = True
        server.config.app.state.control.notify()
        server.should_exit = True

    stop = asyncio.create_task(watch_stop())
    try:
        await server.serve()
    finally:
        stop.cancel()
        with suppress(asyncio.CancelledError):
            await stop


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data", type=Path, default=Path(os.environ["LOCALAPPDATA"]) / "SwitcherLocal")
    parser.add_argument("--homehub-preflight", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    args.data.mkdir(parents=True, exist_ok=True)
    with (args.data / "engine.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        handler = RotatingFileHandler(args.data / "service.log", maxBytes=512 * 1024, backupCount=2, encoding="utf-8")
        logging.basicConfig(level=logging.INFO, handlers=[handler])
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
        pid_file, stop_file = args.data / "engine.pid", args.data / "stop"
        stop_file.unlink(missing_ok=True)
        pid_file.write_text(str(os.getpid()), encoding="ascii")
        try:
            asyncio.run(serve(server, stop_file))
        finally:
            stop_file.unlink(missing_ok=True)
            pid_file.unlink(missing_ok=True)
            handler.close()


if __name__ == "__main__":
    main()

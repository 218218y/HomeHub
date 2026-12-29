import argparse
import asyncio
import json
import msvcrt
import os
import sys
from pathlib import Path

import uvicorn

from backend.app import create_app
from backend.device_observation import observe
from backend.lan import ERRORS
from local_home.backup import backup_database
from local_home.service_log import service_log
from local_home.supervision import serve_managed

PORT = 38733
FRONTEND = Path(__file__).resolve().parent / "dist" / "web"


def runtime(parent: Path, port: int) -> None:
    parent.mkdir(parents=True, exist_ok=True)
    with (parent / "engine.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        with service_log(parent / "service.log"):
            key = os.environ.get("TADIRAN_API_KEY")
            app = create_app(
                parent / "climate.sqlite3",
                FRONTEND,
                port,
                api_key=key,
                preflight=os.environ.get("HOMEHUB_PREFLIGHT") == "1",
            )
            config = uvicorn.Config(
                app,
                host="127.0.0.1",
                port=port,
                workers=1,
                access_log=False,
                log_config=None,
                proxy_headers=False,
                ws_max_size=4096,
                timeout_graceful_shutdown=5,
            )
            server = uvicorn.Server(config)
            asyncio.run(serve_managed(server), loop_factory=config.get_loop_factory())


def main() -> None:
    if sys.argv[1:] == ["--homehub-plan"]:
        from backend.cluster_plan import plan, plan_from_stdin

        raise SystemExit(plan_from_stdin(plan))
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data", type=Path, default=Path(os.environ["LOCALAPPDATA"]) / "TadiranSmartClimate")
    parser.add_argument("--backup-to", type=Path, help="Write an integrity-checked snapshot of the database and exit")
    parser.add_argument("--homehub-observe", nargs=2, metavar=("DEVICE_ID", "ADDRESS"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.homehub_observe:
        if args.backup_to:
            parser.error("Device observation must run by itself")
        identity, address = args.homehub_observe
        try:
            print(json.dumps(asyncio.run(observe(address, identity))))
        except ERRORS:
            parser.exit(2, "Climate identity or readback was not verified.\n")
        return
    if args.backup_to:
        source = args.data / "climate.sqlite3"
        backup_database(source, args.backup_to)
        return
    runtime(args.data, args.port)


if __name__ == "__main__":
    main()

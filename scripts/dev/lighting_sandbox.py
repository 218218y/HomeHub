"""Launch the production Lighting app with a network-free Yeelight adapter."""

import asyncio
import hmac
import os
import sys
from contextlib import nullcontext
from importlib.machinery import SOURCE_SUFFIXES, FileFinder, SourceFileLoader
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]
SOURCE_ROOTS = (ROOT / "apps/lighting", ROOT / "shared/python/local_home")


class LiveSourceLoader(SourceFileLoader):
    def get_code(self, fullname):
        path = self.get_filename(fullname)
        return self.source_to_code(self.get_data(path), path)


def find_live_source(path):
    if not any(Path(path).is_relative_to(root) for root in SOURCE_ROOTS):
        raise ImportError
    return FileFinder(path, (LiveSourceLoader, SOURCE_SUFFIXES))


# Read local .py files on every reload, including edits that preserve size and mtime.
# The interpreter can still reuse the standard library and venv's installed bytecode.
sys.path_hooks.insert(0, find_live_source)
sys.path[:0] = list(map(str, SOURCE_ROOTS))

import uvicorn

import lan
from control import Controller
from local_home.supervision import serve_managed
from run import create_app


class Lamp:
    def __init__(self, *_args, **_kwargs):
        self.properties = {"power": "on", "bright": "45", "ct": "4000", "active_mode": "0", "name": "Sandbox Lighting"}

    async def async_listen(self, _push):
        pass

    async def async_stop_listening(self):
        pass

    async def async_send_command(self, method, params):
        if method == "get_prop":
            return {"result": [self.properties.get(key, "") for key in params]}
        fields = {"set_power": "power", "set_bright": "bright", "set_ct_abx": "ct", "set_name": "name"}
        if method not in fields:
            raise ValueError("Unsupported Sandbox device command")
        self.properties[fields[method]] = str(params[0])
        if method == "set_power" and len(params) == 4:
            self.properties["active_mode"] = "1" if params[3] == 5 else "0"
        return {"result": ["ok"]}


class Transport:
    AsyncBulb = Lamp
    command = staticmethod(lan.command)
    read = staticmethod(lan.read)

    @staticmethod
    async def discover(address):
        device = lan.Device(
            "0xdeadbeef",
            "192.0.2.42",
            "ceiling",
            "sandbox",
            "Sandbox Lighting",
            ("get_prop", "set_power", "set_bright", "set_ct_abx", "set_name"),
        )
        found = {device.id: device} if address in (None, device.ip) else {}
        return found, 0, []


async def main():
    public_port, backend_port = map(int, sys.argv[1:3])
    data, web = map(Path, sys.argv[3:5])
    secret = os.environ.pop("HOMEHUB_DEV_PROXY_KEY").encode()
    cookie = f"homehub_dev_lighting_{public_port}"
    app = create_app(
        public_port,
        data,
        web_directory=web,
        cookie=cookie,
        controller_factory=lambda store: Controller(store, transport=Transport()),
        hardware_guard=nullcontext,
    )

    async def protected(scope, receive, send):
        if scope["type"] != "lifespan":
            supplied = [value for key, value in scope.get("headers", ()) if key == b"x-homehub-dev-proxy"]
            if len(supplied) != 1 or not hmac.compare_digest(secret, supplied[0]):
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    await send({"type": "http.response.start", "status": 403, "headers": []})
                    await send({"type": "http.response.body", "body": b""})
                return
        await app(scope, receive, send)

    config = uvicorn.Config(
        protected,
        host="127.0.0.1",
        port=backend_port,
        proxy_headers=False,
        access_log=False,
        timeout_graceful_shutdown=4,
        limit_concurrency=32,
        ws_max_size=2048,
        log_level="warning",
    )
    server = uvicorn.Server(config)
    loop = asyncio.get_running_loop()

    def parent_watch():
        os.read(sys.stdin.fileno(), 1)
        if not loop.is_closed():
            loop.call_soon_threadsafe(setattr, server, "should_exit", True)

    Thread(target=parent_watch, daemon=True).start()

    def restrict_network(event, args):
        # Uvicorn needs only the local listener. The simulation never opens an outbound socket.
        if event in {
            "socket.connect",
            "socket.sendto",
            "socket.sendmsg",
            "socket.getaddrinfo",
            "socket.gethostbyname",
            "socket.gethostbyaddr",
            "socket.getnameinfo",
        }:
            # The event loop resolves its numeric listening address during bind.
            if event != "socket.getaddrinfo" or args[:2] != ("127.0.0.1", backend_port):
                raise PermissionError("Sandbox outbound network is disabled")
        if event == "socket.bind" and args[1] != ("127.0.0.1", backend_port):
            raise PermissionError("Sandbox may only bind its assigned loopback port")

    sys.addaudithook(restrict_network)
    task = asyncio.create_task(serve_managed(server))
    # Uvicorn has no event for the moment it starts to listen.
    while not server.started and not task.done():  # noqa: ASYNC110
        await asyncio.sleep(0.025)
    if server.started:
        print("homehub-lighting-listening", flush=True)
    await task


if __name__ == "__main__":
    asyncio.run(main())

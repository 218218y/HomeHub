"""Test-only ASGI fault injection at the HTTP boundary.

The browser is free to abort or replace requests. No Playwright route is held
across a React state transition. Commands intercepted here never reach a device.
"""

import asyncio
import json
from urllib.parse import parse_qs


class BrowserFaults:
    def __init__(self, app, root, *, timeout=20, interval=0.02):
        self.app = app
        self.root = root
        self.timeout = timeout
        self.interval = interval

    async def _wait(self, marker):
        async def released():
            while marker.exists():  # noqa: ASYNC110 - another process owns the marker
                await asyncio.sleep(self.interval)

        try:
            await asyncio.wait_for(released(), timeout=self.timeout)
            return True
        except TimeoutError:
            return False

    @staticmethod
    async def _reply(send, status, payload):
        body = json.dumps(payload).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
            }
        )
        await send({"type": "http.response.body", "body": body})

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope["path"]
            method = scope["method"]
            if method == "GET" and path == "/api/devices":
                viewing = parse_qs(scope.get("query_string", b"")).get(b"viewing", [])
                # Explicit synthetic identities, never a filesystem path from HTTP input.
                if viewing in ([b"386af412"], [b"786af400"]):
                    device = viewing[0].decode("ascii")
                    gate = self.root / ("hold-overview-" + device)
                    if gate.exists():
                        (self.root / ("entered-overview-" + device)).touch()
                        if not await self._wait(gate):
                            return await self._reply(send, 504, {"detail": "test overview gate expired"})
                    if (self.root / ("fail-overview-" + device)).exists():
                        return await self._reply(send, 503, {"detail": "unavailable"})
            if method == "POST" and path == "/api/devices/386af412/command":
                gate = self.root / "hold-command"
                if gate.exists():
                    (self.root / "entered-command").touch()
                    if not await self._wait(gate):
                        return await self._reply(send, 504, {"detail": "test command gate expired"})
                    return await self._reply(
                        send, 200, {"outcome": {"state": "uncertain", "code": "unverified", "retryable": False}}
                    )
        await self.app(scope, receive, send)

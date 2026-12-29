"""The live connection of a page: the whole state after every change."""

import asyncio
from contextlib import suppress

from fastapi import FastAPI, WebSocket, WebSocketDisconnect

from boundary import Access
from services import Services


def register_events(app: FastAPI, services: Services, access: Access) -> None:
    @app.websocket("/api/events")
    async def updates(ws: WebSocket) -> None:
        ctl = services.controller
        if (
            ws.headers.get("origin") != access.origin
            or ws.headers.get("host") != access.host
            or not access.recognizes(ws.cookies)
            or len(ctl.events) >= 12
        ):
            await ws.close(code=1008)
            return
        await ws.accept()
        event = asyncio.Event()
        ctl.events.add(event)
        receive = asyncio.create_task(ws.receive())
        try:
            while not receive.done():
                event.clear()
                await ws.send_json(services.overview())
                waiting = asyncio.create_task(event.wait())
                try:
                    await asyncio.wait({receive, waiting}, timeout=20, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    waiting.cancel()
                    with suppress(asyncio.CancelledError):
                        await waiting
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass
        finally:
            receive.cancel()
            ctl.events.discard(event)

"""The live connection of a page: the whole state after every change."""

import asyncio

from fastapi import FastAPI, WebSocket
from starlette.websockets import WebSocketDisconnect

from .boundary import Access
from .services import Services


def register_events(app: FastAPI, services: Services, access: Access, *, preflight: bool) -> None:
    @app.websocket("/api/events")
    async def events(websocket: WebSocket) -> None:
        if (
            preflight
            or websocket.headers.get("host") != access.host
            or websocket.headers.get("origin") != access.origin
            or not access.authorized(websocket.headers, websocket.cookies)
            or len(services.clients) >= 20
        ):
            await websocket.close(1008)
            return
        event = asyncio.Event()
        services.clients.add(websocket)
        services.controller.events.add(event)
        await websocket.accept()
        receive = asyncio.create_task(websocket.receive())
        try:
            while not receive.done():
                event.clear()
                await websocket.send_json(services.snapshot())
                wait = asyncio.create_task(event.wait())
                try:
                    await asyncio.wait({receive, wait}, timeout=20, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    wait.cancel()
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass
        finally:
            receive.cancel()
            services.clients.discard(websocket)
            services.controller.events.discard(event)

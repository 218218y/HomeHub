"""The HTTP interface, one function for each subject."""

import asyncio
import json
from collections.abc import Coroutine
from contextlib import suppress
from datetime import date
from importlib.metadata import version
from typing import Annotated, Any, Literal

from aioswitcher.bridge import SWITCHER_UDP_BROADCAST_PORTS
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import Field

from control import DeviceError
from energy import history as energy_history
from local_home.command_state import command_outcome
from local_home.contracts import Json
from models import AutoShutdown, Backup, Body, Power, Preferences, Schedule, ScheduleRevision, ScheduleState, Uid
from schedule_change import DeletedSchedule, EditedSchedule, NewSchedule, ScheduleChange, SwitchedSchedule


def _health(app: FastAPI, preflight: bool) -> Json:
    control = app.state.control
    listener = app.state.listener
    discovery = "disabled" if listener is None else "stopped" if listener.done() else control.discovery
    return {
        "service": "switcher-local",
        "version": app.version,
        "discovery": discovery,
        "preflight": preflight,
        "ready": discovery in {"listening", "disabled"},
        "storage_error": control.storage_error,
        "discovery_restarts": control.discovery_restarts,
    }


async def _finish_write[T](app: FastAPI, coro: Coroutine[Any, Any, T]) -> T:
    if app.state.stopping:
        coro.close()
        raise DeviceError("busy")
    task = asyncio.create_task(coro)
    app.state.writes.add(task)

    def done(task: asyncio.Task[T]) -> None:
        app.state.writes.discard(task)
        if not task.cancelled():
            task.exception()

    task.add_done_callback(done)
    return await asyncio.shield(task)


async def _dispatch_command(app: FastAPI, coro: Coroutine[Any, Any, str]) -> Json:
    result = await _finish_write(app, coro)
    return {"result": result, "outcome": command_outcome(result)}


def register_overview_routes(app: FastAPI, *, preflight: bool) -> None:
    @app.get("/health")
    async def health():
        return _health(app, preflight)

    @app.get("/api/devices")
    async def devices():
        return app.state.control.snapshot()

    @app.get("/api/events")
    async def events():
        control = app.state.control
        if app.state.stream_count >= 8:
            raise HTTPException(503, "stream_limit")

        async def stream():
            if app.state.stream_count >= 8:
                return
            app.state.stream_count += 1
            try:
                while not app.state.stopping:
                    changed = control.changed
                    yield f"data: {json.dumps(control.snapshot())}\n\n"
                    try:
                        await asyncio.wait_for(changed.wait(), 5)
                    except TimeoutError:
                        pass
                    await asyncio.sleep(0.2)
            finally:
                app.state.stream_count -= 1

        return StreamingResponse(stream(), media_type="text/event-stream")

    @app.get("/api/summary")
    async def summary():
        control = app.state.control
        if app.state.summary_running:
            return {"result": "busy"}
        app.state.summary_running = True
        limit = asyncio.Semaphore(3)

        async def fill(device):
            async with limit:
                uid = device["id"]
                if device["auto_shutdown"] and device["auto_seconds"] is None:
                    with suppress(DeviceError):
                        await control.refresh(uid)
                cached = device["schedule_summary"]
                if device["schedules"] and (cached is None or cached["stale"]):
                    with suppress(DeviceError):
                        await control.schedules(uid)

        try:
            await asyncio.gather(*(fill(row) for row in control.snapshot()["devices"] if row["online"]))
        finally:
            app.state.summary_running = False
        return {"result": "ready"}


def register_device_routes(app: FastAPI) -> None:
    @app.get("/api/devices/{uid}/energy")
    async def energy(
        uid: Uid,
        period: Literal["day", "week", "month", "custom"] = "day",
        start: date | None = None,
        end: date | None = None,
    ) -> Json:
        store = app.state.control.store
        if not any(device["id"] == uid for device in store.devices()):
            raise HTTPException(404, "unknown_device")
        if period == "custom":
            if start is None or end is None:
                raise HTTPException(422, "missing_range")
            try:
                return energy_history(store.db, uid, 0, start, end)
            except ValueError as exc:
                raise HTTPException(422, "invalid_range") from exc
        if start is not None or end is not None:
            raise HTTPException(422, "unexpected_range")
        return energy_history(store.db, uid, {"day": 24, "week": 168, "month": 720}[period])

    @app.patch("/api/devices/{uid}/preferences")
    async def preferences(uid: Uid, body: Preferences):
        control = app.state.control
        if not control.store.preferences(uid, body.model_dump(exclude_unset=True)):
            raise HTTPException(404, "unknown_device")
        control.notify()
        return {"result": "saved"}

    @app.post("/api/devices/{uid}/power")
    async def power(uid: Uid, body: Power):
        return await _dispatch_command(app, app.state.control.power(uid, body.on, body.minutes))

    @app.get("/api/devices/{uid}/state")
    async def refresh_state(uid: Uid):
        return await app.state.control.refresh(uid)

    @app.get("/api/devices/{uid}/auto-shutdown")
    async def get_auto_shutdown(uid: Uid):
        return await app.state.control.auto_shutdown(uid)

    @app.patch("/api/devices/{uid}/auto-shutdown")
    async def set_auto_shutdown(uid: Uid, body: AutoShutdown):
        reply = await _finish_write(app, app.state.control.set_auto_shutdown(uid, body.minutes, body.expected_seconds))
        return {**reply, "outcome": command_outcome(reply["result"])}


def register_schedule_routes(app: FastAPI) -> None:
    async def change(uid: str, revision: str, wanted: ScheduleChange) -> Json:
        return await _dispatch_command(app, app.state.control.change_schedule(uid, revision, wanted))

    @app.get("/api/devices/{uid}/schedules")
    async def schedules(uid: Uid, cached: bool = False):
        control = app.state.control
        live = control.live.get(uid)
        if cached and live and live.schedules is not None:
            return live.schedules
        return await control.schedules(uid)

    @app.post("/api/devices/{uid}/schedules")
    async def create_schedule(uid: Uid, body: Schedule):
        values = {"start": body.start, "end": body.end, "days": sorted(body.days), "enabled": True}
        return await change(uid, body.revision, NewSchedule(values))

    @app.patch("/api/devices/{uid}/schedules/{slot}")
    async def set_schedule_enabled(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: ScheduleState):
        return await change(uid, body.revision, SwitchedSchedule(str(slot), body.enabled))

    @app.put("/api/devices/{uid}/schedules/{slot}")
    async def edit_schedule(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: Schedule):
        values = {"start": body.start, "end": body.end, "days": sorted(body.days)}
        return await change(uid, body.revision, EditedSchedule(str(slot), values))

    @app.delete("/api/devices/{uid}/schedules/{slot}")
    async def delete_schedule(uid: Uid, slot: Annotated[int, Field(ge=0, le=15)], body: ScheduleRevision):
        return await change(uid, body.revision, DeletedSchedule(str(slot)))


def register_settings_routes(app: FastAPI, *, preflight: bool) -> None:
    @app.get("/api/history")
    async def history():
        return app.state.control.store.history()

    @app.patch("/api/alerts/{event}")
    async def acknowledge(event: Annotated[int, Field(ge=1)], body: Body):
        if not app.state.control.store.acknowledge(event):
            raise HTTPException(404, "unknown_alert")
        app.state.control.notify()
        return {"result": "saved"}

    @app.get("/api/backup")
    async def export_backup():
        return {"version": 1, "devices": app.state.control.store.export_preferences()}

    @app.put("/api/backup")
    async def import_backup(body: Backup):
        control = app.state.control
        restored = control.store.restore_preferences(body.devices)
        control.notify()
        return {"restored": restored}

    @app.get("/api/diagnostics")
    async def diagnostics():
        snapshot = app.state.control.snapshot()
        return {
            **_health(app, preflight),
            "aioswitcher": version("aioswitcher"),
            "udp_ports": SWITCHER_UDP_BROADCAST_PORTS,
            "streams": app.state.stream_count,
            "alerts": len(snapshot["alerts"]),
            "devices": [
                {key: row[key] for key in ("model", "online", "age", "reading_age", "tcp", "auth_required")}
                for row in snapshot["devices"]
            ],
        }

    @app.get("/api/schema")
    async def schema():
        return app.openapi()

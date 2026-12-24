import asyncio
import hmac
import msvcrt
from contextlib import asynccontextmanager, nullcontext, suppress
from uuid import uuid4

from fastapi import HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import Field

import lan
from control import (
    TITLES,
    Action,
    Controller,
    Model,
    Profile,
    RateLimit,
    Schedule,
    Store,
    actions_conflict,
    capture,
    equal,
    is_shutdown,
    schedule_definition,
)
from library import Backup, Library
from local_home.command_state import CommandState, command_outcome
from local_home.errors import Conflict, Invalid, NotFound
from local_home.household_schedules import HouseholdSchedules
from local_home.scheduler import Scheduler
from local_home.supervision import Worker, service_health, stop_workers


class ProfileName(Model):
    name: TITLES


class NativeTimer(Model):
    minutes: int | None = Field(default=None, strict=True, ge=1, le=60)


def service_lifespan(data, *, preflight=False, controller_factory=Controller, hardware_guard):
    @asynccontextmanager
    async def lifespan(app):
        data.parent.mkdir(parents=True, exist_ok=True)
        ownership = nullcontext() if preflight else hardware_guard()
        with ownership, data.with_suffix(data.suffix + ".lock").open("a+b") as lock:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            store = Store(data)
            app.state.workers = []
            try:
                controller = controller_factory(store)
                app.state.store = store
                app.state.controller = controller
                if not preflight:
                    household = HouseholdSchedules(
                        data.parent,
                        store,
                        controller,
                        "lighting",
                        lambda form, devices: schedule_definition(Schedule(**form), devices[0]),
                        controller.resolve_action,
                    )
                    engine = Scheduler(
                        store,
                        controller,
                        actions_conflict,
                        is_shutdown=is_shutdown,
                        resolve_action=controller.resolve_action,
                        household=household,
                    )
                    app.state.workers.append(Worker("scheduler", engine.run, 5, controller.changed))
                    app.state.workers.append(Worker("device_monitor", controller.loop, 45, controller.changed))
                yield
            finally:
                try:
                    cleanup = getattr(app.state, "restore_preview", None)
                    if cleanup:
                        with suppress(TimeoutError):
                            async with asyncio.timeout(3):
                                await cleanup()
                finally:
                    try:
                        await stop_workers(app.state.workers)
                    finally:
                        store.db.close()

    return lifespan


def add_controls(app, api, origin, cookie, session):
    selected = lambda: app.state.controller
    store = lambda: app.state.store

    def require_device(identity=None):
        device = selected().device
        if not device or (identity is not None and device["id"] != identity):
            raise NotFound("המנורה טרם זוהתה")
        return device

    library = Library(store, selected, require_device)

    def refusal(status):
        async def respond(_request, error):
            return JSONResponse({"detail": str(error)}, status)

        return respond

    for kind, status in ((Invalid, 422), (NotFound, 404), (Conflict, 409)):
        app.add_exception_handler(kind, refusal(status))

    def overview():
        ctl = selected()
        profiles = library.profiles()
        active = next((p["id"] for p in profiles if equal(p["action"], ctl.state)), None) if ctl.online else None
        return {
            "device": ctl.device,
            "name": library.name(),
            "state": ctl.state,
            "online": ctl.online,
            "seen": ctl.seen,
            "pending": ctl.pending,
            "active_profile": active,
            "profiles": profiles,
            "schedules": library.schedules(),
            "health": service_health(store(), app.state.workers),
            "history": sorted(store().all("history").values(), key=lambda item: item["time"], reverse=True)[:35],
        }

    async def manual(action, identity=None):
        device = require_device(identity)
        ctl = selected()
        identity = device["id"]
        generation = ctl.override(identity)
        fields = {key: value for key, value in action.items() if key != "transition_ms"}
        verified: list[str] = []

        def report(matches):
            verified[:] = [key for key, value in fields.items() if matches({key: value})]

        result = await ctl.command(
            identity, action, guard=lambda: ctl.generations[identity] == generation, report=report, external=False
        )
        return {
            "status": result,
            "outcome": command_outcome(result),
            "state": ctl.state,
            "verified_fields": verified,
            "unverified_fields": [key for key in fields if key not in verified],
        }

    preview = None
    preview_task = None

    async def restore_preview(token):
        nonlocal preview, preview_task
        ctl = selected()
        async with ctl.gate:
            if not preview or preview["token"] != token:
                return {"status": "canceled"}
            saved, preview = preview, None
            if preview_task and preview_task is not asyncio.current_task():
                preview_task.cancel()
            preview_task = None
            try:
                current = await ctl.refresh()

                def unchanged():
                    return ctl.generations.get(saved["device"], 0) == saved["generation"]

                if current != saved["after"] or not unchanged():
                    return {"status": "superseded"}
                ctl.override(saved["device"])
                generation = ctl.generations[saved["device"]]
                return {
                    "status": await ctl.apply(
                        saved["before"],
                        lambda: ctl.generations.get(saved["device"], 0) == generation and ctl.state == current,
                    )
                }
            except (RateLimit, *lan.ERRORS):
                return {"status": "unverified"}

    async def preview_timeout(token):
        await asyncio.sleep(60)
        await restore_preview(token)

    async def restore_on_shutdown():
        if preview:
            await restore_preview(preview["token"])

    app.state.restore_preview = restore_on_shutdown

    @app.post(api + "/preview")
    async def preview_profile(action: Action):
        nonlocal preview, preview_task
        device = require_device()
        ctl = selected()
        async with ctl.gate:
            if preview:
                raise HTTPException(409, "תצוגה חיה אחרת עדיין פעילה")
            try:
                original = await ctl.refresh()
                before = capture(original)
            except (RateLimit, *lan.ERRORS) as error:
                raise HTTPException(409, "לא ניתן לאמת את המצב לפני התצוגה החיה") from error
            identity = device["id"]
            generation = ctl.override(identity)
            after = None

            def report(_matches):
                nonlocal after
                after = ctl.state.copy()

            fields = action.model_dump(exclude_none=True)
            result = await ctl.apply(fields, lambda: ctl.generations.get(identity, 0) == generation, report=report)
            if after is None or ctl.generations.get(identity, 0) != generation:
                return {"status": result}

            # Mode changes can also alter the lamp's reported level or color.
            expected_changes = set(fields)
            if "main_kelvin" in fields:
                expected_changes.add("main_night")
            if {"ambient_rgb", "ambient_kelvin", "ambient_hue"} & fields.keys():
                expected_changes.update(
                    ("ambient_mode", "ambient_rgb", "ambient_kelvin", "ambient_hue", "ambient_saturation")
                )
            edited = {key for key in original.keys() | after.keys() if original.get(key) != after.get(key)}
            for channel in ("main", "ambient"):
                power = channel + "_power"
                if power in fields and power in edited:
                    expected_changes.update(key for key in edited if key.startswith(channel + "_"))
            if "main_night" in expected_changes and "main_night" in edited:
                expected_changes.add("main_brightness")
            if edited - expected_changes:
                return {"status": "superseded"}
            token = str(uuid4())
            preview = {"token": token, "before": before, "after": after, "device": identity, "generation": generation}
            preview_task = asyncio.create_task(preview_timeout(token))
            return {"status": result, "token": token}

    @app.delete(api + "/preview/{token}")
    async def end_preview(token: str):
        return await restore_preview(token)

    @app.get(api + "/overview")
    async def view():
        return overview()

    @app.get(api + "/devices")
    async def devices():
        value = overview()
        return [{key: value[key] for key in ("device", "name", "state", "online", "seen")}] if value["device"] else []

    @app.get(api + "/devices/{id}")
    async def device(id: str):
        require_device(id)
        return (await devices())[0]

    @app.get(api + "/devices/{id}/capabilities")
    async def capabilities(id: str):
        info = require_device(id)
        return {
            "model": info["model"],
            "firmware": info["firmware"],
            "methods": info["commands"],
            "state_fields": sorted(selected().state),
            "local_timezone": "Asia/Jerusalem",
        }

    @app.patch(api + "/devices/{id}/state")
    async def state(id: str, action: Action):
        return await manual(action.model_dump(exclude_none=True), id)

    async def channel(id, action, wanted):
        fields = action.model_dump(exclude_none=True)
        if any(not key.startswith(wanted + "_") and key != "transition_ms" for key in fields):
            raise HTTPException(422, "הפעולה כוללת שדות של ערוץ אחר")
        return await manual(fields, id)

    @app.patch(api + "/devices/{id}/main")
    async def main_channel(id: str, action: Action):
        return await channel(id, action, "main")

    @app.patch(api + "/devices/{id}/ambient")
    async def ambient_channel(id: str, action: Action):
        return await channel(id, action, "ambient")

    @app.patch(api + "/devices/{id}/name")
    async def rename(id: str, body: ProfileName):
        require_device(id)
        library.rename_device(body.name)
        return body

    async def native(id, writer=None, parameters=()):
        device = require_device(id)
        ctl = selected()
        if "cron_get" not in device["commands"] or (writer and writer not in device["commands"]):
            raise HTTPException(409, "ההתקן אינו מפרסם תמיכה בטיימר כיבוי")
        async with ctl.gate:
            try:
                await ctl.connect()
                ctl.budget(writes=int(bool(writer)), reads=1)
                if writer:
                    await ctl.send(writer, [0, *parameters])
                await ctl.rate()
                values = await ctl.transport.command(ctl.bulb, "cron_get", [0])
                if (
                    not isinstance(values, list)
                    or len(values) > 1
                    or any(
                        not isinstance(item, dict)
                        or item.get("type") != 0
                        or type(item.get("delay")) is not int
                        or item["delay"] < 0
                        for item in values
                    )
                ):
                    raise ValueError("Invalid cron_get reply")
                verified = True
                if writer == "cron_del":
                    verified = not values
                elif writer == "cron_add":
                    verified = bool(values and max(0, parameters[0] - 1) <= values[0]["delay"] <= parameters[0])
                reply = {"timers": values, "source": "device", "verified": verified}
                if writer:
                    reply["outcome"] = command_outcome("verified" if verified else "unverified")
                return reply
            except (RateLimit, *lan.ERRORS) as error:
                raise HTTPException(409, "לא ניתן לאמת את הטיימר מול המנורה") from error

    @app.get(api + "/devices/{id}/timer")
    async def get_timer(id: str):
        return await native(id)

    @app.post(api + "/devices/{id}/timer")
    async def set_timer(id: str, body: NativeTimer):
        if body.minutes is None:
            return await native(id, "cron_del")
        return await native(id, "cron_add", [body.minutes])

    @app.post(api + "/devices/{id}/power-on-default")
    async def save_default(id: str):
        device = require_device(id)
        ctl = selected()
        saved = []
        async with ctl.gate:
            try:
                state = await ctl.refresh()
                for field, method in (("main_power", "set_default"), ("ambient_power", "bg_set_default")):
                    if method in device["commands"] and state.get(field):
                        await ctl.send(method, [])
                        saved.append(field.removesuffix("_power"))
            except (RateLimit, *lan.ERRORS):
                status = "partial" if saved else "unverified"
                return {"status": status, "outcome": command_outcome(status), "accepted": saved}
        status = "accepted" if saved else "unsupported"
        return {
            "status": status,
            "accepted": saved,
            "outcome": command_outcome(status, state=CommandState.ACKNOWLEDGED if saved else CommandState.REJECTED),
        }

    @app.get(api + "/profiles")
    async def profiles():
        return library.profiles()

    @app.post(api + "/profiles", status_code=201)
    async def create_profile(body: Profile):
        return library.create_profile(body)

    @app.post(api + "/profiles/capture", status_code=201)
    async def capture_profile(body: ProfileName):
        ctl = selected()
        if not ctl.online:
            raise HTTPException(409, "נדרש חיבור פעיל לקריאת מצב")
        async with ctl.gate:
            try:
                state = await ctl.refresh()
                action = capture(state)
            except (RateLimit, *lan.ERRORS) as error:
                raise HTTPException(409, "לא ניתן לאמת את מצב המנורה כרגע") from error
        return library.create_profile(Profile(name=body.name, action=Action(**action)))

    @app.patch(api + "/profiles/{id}")
    async def update_profile(id: str, body: Profile):
        return library.update_profile(id, body)

    @app.delete(api + "/profiles/{id}")
    async def delete_profile(id: str):
        library.delete_profile(id)
        return {"ok": True}

    @app.post(api + "/profiles/{id}/apply")
    async def apply_profile(id: str):
        return await manual(library.named("profiles", id)["action"])

    @app.get(api + "/schedules")
    async def schedules():
        return library.schedules()

    @app.post(api + "/schedules", status_code=201)
    async def create_schedule(body: Schedule):
        return library.create_schedule(body)

    @app.patch(api + "/schedules/{id}")
    async def update_schedule(id: str, body: Schedule):
        return library.update_schedule(id, body)

    @app.post(api + "/schedules/{id}/skip")
    async def skip_schedule(id: str):
        return library.toggle_skip(id)

    @app.delete(api + "/schedules/{id}")
    async def delete_schedule(id: str):
        library.delete_schedule(id)
        return {"ok": True}

    @app.get(api + "/backup")
    async def export():
        return JSONResponse(
            library.export_backup(), headers={"Content-Disposition": 'attachment; filename="lighting-backup.json"'}
        )

    @app.post(api + "/backup")
    async def restore(body: Backup):
        library.restore_backup(body)
        return {"ok": True}

    @app.websocket("/api/events")
    async def updates(ws: WebSocket):
        ctl = selected()
        provided = ws.cookies.get(cookie, "")
        if (
            ws.headers.get("origin") != origin
            or ws.headers.get("host") != origin.removeprefix("http://")
            or not hmac.compare_digest(provided.encode(), session.encode())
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
                await ws.send_json(overview())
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

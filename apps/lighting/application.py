import asyncio
import hmac
import msvcrt
from contextlib import asynccontextmanager, nullcontext, suppress
from time import time
from uuid import uuid4

from fastapi import HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from local_home.command_state import CommandState, command_outcome
from local_home.scheduler import Scheduler, next_run, overlapping
from local_home.supervision import Worker, service_health
from pydantic import Field

import lan
from control import Action, Controller, Model, OFF, Profile, RateLimit, Schedule, Store, TITLES, actions_conflict, capture, equal, schedule_record


class ProfileName(Model):
    name: TITLES


class Backup(Model):
    version: int
    name: TITLES
    profiles: dict[str, Profile] = Field(max_length=120)
    schedules: dict[str, Schedule] = Field(max_length=150)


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
                    engine = Scheduler(store, controller, actions_conflict,
                                       is_shutdown=lambda action: action.keys() <= OFF.keys() | {"transition_ms"} and
                                       all(action.get(key) is value for key, value in OFF.items()),
                                       resolve_action=controller.resolve_action)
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
                    for worker in app.state.workers:
                        worker.task.cancel()
                    try:
                        await asyncio.gather(*(worker.task for worker in app.state.workers), return_exceptions=True)
                    finally:
                        store.db.close()
    return lifespan


def add_controls(app, api, origin, cookie, session):
    selected = lambda: app.state.controller
    store = lambda: app.state.store

    def require_device(identity=None):
        device = selected().device
        if not device or (identity is not None and device["id"] != identity):
            raise HTTPException(404, "המנורה טרם זוהתה")
        return device

    def named(table, identity):
        item = store().get(table, identity)
        if item is None:
            raise HTTPException(404, "הפריט לא נמצא")
        return item

    def schedule_view(identity, item):
        upcoming = next_run(item, max(time(), item["cursor"]))
        skipping = bool(upcoming and upcoming[0] == item.get("skip"))
        if skipping:
            upcoming = next_run(item, upcoming[0])
        return {"id": identity, **item["form"], "next": upcoming[0] if upcoming else None,
                "skipping": skipping, "source": "local"}

    def overview():
        ctl = selected()
        profiles = [{"id": identity, **item} for identity, item in store().all("profiles").items()]
        profiles.sort(key=lambda item: not item["favorite"])
        active = next((p["id"] for p in profiles if equal(p["action"], ctl.state)), None) if ctl.online else None
        schedules = [schedule_view(identity, item) for identity, item in store().all("schedules").items()]
        schedules.sort(key=lambda item: item["next"] or float("inf"))
        return {
            "device": ctl.device, "name": store().get("settings", "name") or "המנורה שלי",
            "state": ctl.state, "online": ctl.online, "seen": ctl.seen, "pending": ctl.pending,
            "active_profile": active, "profiles": profiles, "schedules": schedules,
            "health": service_health(store(), app.state.workers),
            "history": sorted(store().all("history").values(), key=lambda item: item["time"], reverse=True)[:35],
        }

    async def manual(action, identity=None):
        device = require_device(identity)
        ctl = selected()
        identity = device["id"]
        generation = ctl.override(identity)
        fields = {key: value for key, value in action.items() if key != "transition_ms"}
        verified = []

        def report(matches):
            verified[:] = [key for key, value in fields.items() if matches({key: value})]

        result = await ctl.command(identity, action, guard=lambda: ctl.generations[identity] == generation,
                                   report=report, external=False)
        return {"status": result, "outcome": command_outcome(result), "state": ctl.state, "verified_fields": verified,
                "unverified_fields": [key for key in fields if key not in verified]}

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
                return {"status": await ctl.apply(saved["before"],
                        lambda: ctl.generations.get(saved["device"], 0) == generation and ctl.state == current)}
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
                expected_changes.update(("ambient_mode", "ambient_rgb", "ambient_kelvin", "ambient_hue", "ambient_saturation"))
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
            preview = {"token": token, "before": before, "after": after,
                       "device": identity, "generation": generation}
            preview_task = asyncio.create_task(preview_timeout(token))
            return {"status": result, "token": token}

    @app.delete(api + "/preview/{token}")
    async def end_preview(token: str):
        return await restore_preview(token)

    def replace(table, identity, item):
        with store().transaction():
            store().put(table, identity, item)
        selected().changed()

    def erase(table, identity):
        with store().transaction():
            store().remove(table, identity)
        selected().changed()

    def prepare_schedule(form, identity, others, profiles):
        if form.profile and form.profile not in profiles:
            raise HTTPException(422, "פרופיל התאורה אינו קיים")
        device = require_device()
        item = schedule_record(form, device["id"])
        for key, existing in others.items():
            if key != identity and overlapping(item, existing, actions_conflict):
                raise HTTPException(409, f"המועד מתנגש עם התזמון {existing['name']}")
        return item

    @app.get(api + "/overview")
    async def view():
        return overview()

    @app.get(api + "/devices")
    async def devices():
        value = overview()
        return ([{key: value[key] for key in ("device", "name", "state", "online", "seen")}]
                if value["device"] else [])

    @app.get(api + "/devices/{id}")
    async def device(id: str):
        require_device(id)
        return (await devices())[0]

    @app.get(api + "/devices/{id}/capabilities")
    async def capabilities(id: str):
        info = require_device(id)
        return {"model": info["model"], "firmware": info["firmware"], "methods": info["commands"],
                "state_fields": sorted(selected().state), "local_timezone": "Asia/Jerusalem"}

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
        replace("settings", "name", body.name)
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
                if not isinstance(values, list) or len(values) > 1 or any(
                    not isinstance(item, dict) or item.get("type") != 0
                    or type(item.get("delay")) is not int or item["delay"] < 0 for item in values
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
        return {"status": status, "accepted": saved, "outcome":
                command_outcome(status, state=CommandState.ACKNOWLEDGED if saved else CommandState.REJECTED)}

    @app.get(api + "/profiles")
    async def profiles():
        return overview()["profiles"]

    @app.post(api + "/profiles", status_code=201)
    async def create_profile(body: Profile):
        if len(store().all("profiles")) >= 120:
            raise HTTPException(409, "הגעתם למכסת הפרופילים")
        identity = str(uuid4())
        item = {**body.model_dump(exclude_none=True), "updated": time()}
        replace("profiles", identity, item)
        return {"id": identity, **item}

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
        return await create_profile(Profile(name=body.name, action=Action(**action)))

    @app.patch(api + "/profiles/{id}")
    async def update_profile(id: str, body: Profile):
        named("profiles", id)
        item = {**body.model_dump(exclude_none=True), "updated": time()}
        replace("profiles", id, item)
        return {"id": id, **item}

    @app.delete(api + "/profiles/{id}")
    async def delete_profile(id: str):
        named("profiles", id)
        if any(item["form"].get("profile") == id for item in store().all("schedules").values()):
            raise HTTPException(409, "יש להעביר או למחוק את התזמונים שמשתמשים בפרופיל")
        erase("profiles", id)
        return {"ok": True}

    @app.post(api + "/profiles/{id}/apply")
    async def apply_profile(id: str):
        return await manual(named("profiles", id)["action"])

    @app.get(api + "/schedules")
    async def schedules():
        return overview()["schedules"]

    @app.post(api + "/schedules", status_code=201)
    async def create_schedule(body: Schedule):
        current = store().all("schedules")
        if len(current) >= 150:
            raise HTTPException(409, "הגעתם למכסת התזמונים")
        identity = str(uuid4())
        item = prepare_schedule(body, identity, current, store().all("profiles"))
        replace("schedules", identity, item)
        return schedule_view(identity, item)

    @app.patch(api + "/schedules/{id}")
    async def update_schedule(id: str, body: Schedule):
        named("schedules", id)
        item = prepare_schedule(body, id, store().all("schedules"), store().all("profiles"))
        replace("schedules", id, item)
        return schedule_view(id, item)

    @app.post(api + "/schedules/{id}/skip")
    async def skip_schedule(id: str):
        item = named("schedules", id)
        upcoming = next_run(item, max(item["cursor"], time()))
        if not upcoming:
            raise HTTPException(409, "אין ביצוע קרוב לדילוג")
        item["skip"] = None if item.get("skip") == upcoming[0] else upcoming[0]
        item["revision"] = str(uuid4())
        replace("schedules", id, item)
        return schedule_view(id, item)

    @app.delete(api + "/schedules/{id}")
    async def delete_schedule(id: str):
        named("schedules", id)
        erase("schedules", id)
        return {"ok": True}

    @app.get(api + "/backup")
    async def export():
        data = {"version": 1, "name": overview()["name"],
                "profiles": {id: {k: v for k, v in p.items() if k != "updated"} for id, p in store().all("profiles").items()},
                "schedules": {id: s["form"] for id, s in store().all("schedules").items()}}
        return JSONResponse(data, headers={"Content-Disposition": 'attachment; filename="lighting-backup.json"'})

    @app.post(api + "/backup")
    async def restore(body: Backup):
        if body.version != 1:
            raise HTTPException(422, "גרסת הגיבוי אינה נתמכת")
        profiles = {id: {**item.model_dump(exclude_none=True), "updated": time()} for id, item in body.profiles.items()}
        schedules = {}
        for id, item in body.schedules.items():
            schedules[id] = prepare_schedule(item, id, schedules, profiles)
        with store().transaction():
            for table, items in (("profiles", profiles), ("schedules", schedules)):
                for id in store().all(table):
                    store().remove(table, id)
                for id, item in items.items():
                    store().put(table, id, item)
            store().put("settings", "name", body.name)
        selected().changed()
        return {"ok": True}

    @app.websocket("/api/events")
    async def updates(ws: WebSocket):
        ctl = selected()
        provided = ws.cookies.get(cookie, "")
        if (ws.headers.get("origin") != origin or ws.headers.get("host") != origin.removeprefix("http://")
                or not hmac.compare_digest(provided.encode(), session.encode()) or len(ctl.events) >= 12):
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

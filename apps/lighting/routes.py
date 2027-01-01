"""The HTTP interface, one function for each subject."""

from typing import Literal
from uuid import UUID

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import Field

import lan
from control import RateLimit
from lamp_state import WIRE, capture, normalized
from library import Backup
from local_home.command_state import CommandState, command_outcome
from local_home.contracts import Json
from local_home.household_schedules import change_schedule
from local_home.refusals import NOT_DISPATCHED
from models import Action, Model, Profile, Schedule, Title
from native_timer import native_timer
from preview import Preview
from services import Services


class ProfileName(Model):
    name: Title


class LightStep(Model):
    channel: Literal["main", "ambient"]
    field: Literal["brightness", "kelvin"]
    delta: Literal[-10, -5, 5, 10]


class LightFlow(Model):
    channel: Literal["main", "ambient"]
    effect: Literal["sunrise", "sunset", "stop"]
    minutes: Literal[1, 5, 15, 30]


def flow_parameters(body: LightFlow, brightness: int) -> list[int | str]:
    if body.effect == "stop":
        return []
    rising = body.effect == "sunrise"
    steps = body.minutes
    start, end = (1, 100) if rising else (brightness, 1)
    colors = [round(2700 + 1800 * (i / steps if rising else 1 - i / steps)) for i in range(steps + 1)]
    frames = [
        f"{60000 if i else 100},2,{color},{round(start + (end - start) * i / steps)}" for i, color in enumerate(colors)
    ]
    return [len(frames), 1 if rising else 2, ",".join(frames)]


class NativeTimer(Model):
    minutes: int | None = Field(default=None, strict=True, ge=1, le=60)


def register_preview_routes(app: FastAPI, api: str, preview: Preview) -> None:
    @app.post(api + "/preview")
    async def preview_profile(action: Action):
        return await preview.start(action)

    @app.delete(api + "/preview/{token}")
    async def end_preview(token: str):
        return await preview.end(token)


def register_device_routes(app: FastAPI, api: str, services: Services) -> None:
    @app.get(api + "/overview")
    async def view():
        return {**services.overview(), "stepProtocol": 1}

    @app.get(api + "/devices")
    async def devices():
        value = services.overview()
        return [{key: value[key] for key in ("device", "name", "state", "online", "seen")}] if value["device"] else []

    @app.get(api + "/devices/{id}")
    async def device(id: str):
        services.device(id)
        return (await devices())[0]

    @app.get(api + "/devices/{id}/capabilities")
    async def capabilities(id: str):
        info = services.device(id)
        return {
            "model": info["model"],
            "firmware": info["firmware"],
            "methods": info["commands"],
            "state_fields": sorted(services.controller.state),
            "local_timezone": "Asia/Jerusalem",
        }

    @app.patch(api + "/devices/{id}/state")
    async def state(id: str, action: Action):
        return await services.manual(action.model_dump(exclude_none=True), id)

    async def channel(id, action, wanted):
        fields = action.model_dump(exclude_none=True)
        if any(not key.startswith(wanted + "_") and key != "transition_ms" for key in fields):
            raise HTTPException(422, "הפעולה כוללת שדות של ערוץ אחר", NOT_DISPATCHED)
        return await services.manual(fields, id)

    @app.patch(api + "/devices/{id}/main")
    async def main_channel(id: str, action: Action):
        return await channel(id, action, "main")

    @app.patch(api + "/devices/{id}/ambient")
    async def ambient_channel(id: str, action: Action):
        return await channel(id, action, "ambient")

    @app.patch(api + "/devices/{id}/name")
    async def rename(id: str, body: ProfileName):
        services.device(id)
        services.library.rename_device(body.name)
        return body


def register_native_routes(app: FastAPI, api: str, services: Services) -> None:
    @app.post(api + "/devices/{id}/step")
    async def light_step(id: str, body: LightStep):
        ctl = services.controller
        key = body.channel + "_" + body.field
        method = WIRE[key][0]
        ambient = body.channel == "ambient"
        low, high, scale = (1, 100, 1) if body.field == "brightness" else (2700, 6500, 38)
        async with ctl.gate:
            device = services.device(id)
            if not {method, "get_prop"}.issubset(device["commands"]):
                raise HTTPException(409, "הערוץ אינו תומך בשינוי המבוקש")
            try:
                await ctl.connect()
                ctl.budget(writes=1, reads=2)
                await ctl.rate()
                raw = await ctl.transport.read(ctl.bulb)
                current = normalized(raw)
                value = current.get(key)
                if (
                    current.get(body.channel + "_power") is not True
                    or raw.get("bg_flowing" if ambient else "flowing") != "0"
                    or (not ambient and current.get("main_night") is not False)
                    or (ambient and body.field == "kelvin" and current.get("ambient_mode") != 2)
                    or type(value) is not int
                    or not low <= value <= high
                ):
                    raise HTTPException(409, "נדרש ערוץ דולק ללא רצף פעיל ובמצב תאורה מתאים")
                target = min(high, max(low, value + body.delta * scale))
                if target != value:
                    ctl.override(id)
                    await ctl.send(method, [target, "sudden", 0])
                    current = await ctl.refresh(external=False)
                status = "verified" if current.get(key) == target else "unverified"
            except (RateLimit, *lan.ERRORS):
                status = "unverified"
            return {"status": status, "outcome": command_outcome(status)}

    @app.post(api + "/devices/{id}/flow")
    async def light_flow(id: str, body: LightFlow):
        ctl = services.controller
        prefix = "bg_" if body.channel == "ambient" else ""
        starting = body.effect != "stop"
        method = prefix + ("start_cf" if starting else "stop_cf")
        async with ctl.gate:
            device = services.device(id)
            if not {method, prefix + "stop_cf", "get_prop"}.issubset(device["commands"]):
                raise HTTPException(409, "הרצף אינו נתמך בערוץ הזה")
            try:
                await ctl.connect()
                ctl.budget(writes=1, reads=2)
                await ctl.rate()
                before = await ctl.transport.read(ctl.bulb)
                if before.get(prefix + "flowing") != ("0" if starting else "1"):
                    raise HTTPException(409, "מצב הרצף השתנה או אינו ידוע")
                power = before.get("bg_power") if prefix else before.get("main_power", before.get("power"))
                if starting and (power != "on" or (not prefix and before.get("active_mode") == "1")):
                    raise HTTPException(409, "הדליקו את הערוץ במצב רגיל לפני הפעלת רצף")
                raw = str(before.get(prefix + "bright"))
                level = (int(raw) if raw.isdecimal() else 0) if starting else 1
                if not 1 <= level <= 100:
                    raise HTTPException(409, "עוצמת התאורה אינה ידועה")
                ctl.override(id)
                await ctl.send(method, flow_parameters(body, level))
                await ctl.rate()
                after = await ctl.transport.read(ctl.bulb)
                status = "verified" if after.get(prefix + "flowing") == ("1" if starting else "0") else "unverified"
            except (RateLimit, *lan.ERRORS):
                status = "unverified"
            return {"status": status, "outcome": command_outcome(status)}

    @app.get(api + "/devices/{id}/timer")
    async def get_timer(id: str):
        return await native_timer(services, id)

    @app.post(api + "/devices/{id}/timer")
    async def set_timer(id: str, body: NativeTimer):
        if body.minutes is None:
            return await native_timer(services, id, "cron_del")
        return await native_timer(services, id, "cron_add", [body.minutes])

    @app.post(api + "/devices/{id}/power-on-default")
    async def save_default(id: str):
        device = services.device(id)
        ctl = services.controller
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


def register_profile_routes(app: FastAPI, api: str, services: Services) -> None:
    @app.get(api + "/profiles")
    async def profiles():
        return services.library.profiles()

    @app.post(api + "/profiles", status_code=201)
    async def create_profile(body: Profile):
        return services.library.create_profile(body)

    @app.post(api + "/profiles/capture", status_code=201)
    async def capture_profile(body: ProfileName):
        ctl = services.controller
        if not ctl.online:
            raise HTTPException(409, "נדרש חיבור פעיל לקריאת מצב")
        async with ctl.gate:
            try:
                state = await ctl.refresh()
                action = capture(state)
            except (RateLimit, *lan.ERRORS) as error:
                raise HTTPException(409, "לא ניתן לאמת את מצב המנורה כרגע") from error
        return services.library.create_profile(Profile(name=body.name, action=Action(**action)))

    @app.patch(api + "/profiles/{id}")
    async def update_profile(id: str, body: Profile):
        return services.library.update_profile(id, body)

    @app.delete(api + "/profiles/{id}")
    async def delete_profile(id: str):
        services.library.delete_profile(id)
        return {"ok": True}

    @app.post(api + "/profiles/{id}/apply")
    async def apply_profile(id: str):
        return await services.manual(services.library.named("profiles", id)["action"])


def register_schedule_routes(app: FastAPI, api: str, services: Services) -> None:
    @app.get(api + "/schedules")
    async def schedules():
        return services.library.schedules()

    @app.post(api + "/schedules", status_code=201)
    async def create_schedule(body: Schedule, mutation: UUID | None = None):
        return change_schedule(
            services.library.store(),
            None,
            None,
            mutation,
            body.model_dump(mode="json"),
            lambda: services.library.create_schedule(body),
        )

    @app.patch(api + "/schedules/{id}")
    async def update_schedule(id: str, body: Schedule, expected: str | None = None):
        return change_schedule(
            services.library.store(),
            id,
            expected,
            None,
            {},
            lambda: services.library.update_schedule(id, body),
        )

    @app.post(api + "/schedules/{id}/skip")
    async def skip_schedule(id: str, expected: str | None = None):
        return change_schedule(
            services.library.store(),
            id,
            expected,
            None,
            {},
            lambda: services.library.toggle_skip(id),
        )

    @app.delete(api + "/schedules/{id}")
    async def delete_schedule(id: str, expected: str | None = None):
        def perform() -> Json:
            services.library.delete_schedule(id)
            return {"ok": True}

        return change_schedule(
            services.library.store(),
            id,
            expected,
            None,
            {},
            perform,
        )


def register_backup_routes(app: FastAPI, api: str, services: Services) -> None:
    @app.get(api + "/backup")
    async def export():
        return JSONResponse(
            services.library.export_backup(),
            headers={"Content-Disposition": 'attachment; filename="lighting-backup.json"'},
        )

    @app.post(api + "/backup")
    async def restore(body: Backup):
        services.library.restore_backup(body)
        return {"ok": True}

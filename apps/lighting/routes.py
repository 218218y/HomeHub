"""The HTTP interface, one function for each subject."""

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import Field

import lan
from control import RateLimit
from lamp_state import capture
from library import Backup
from local_home.command_state import CommandState, command_outcome
from local_home.refusals import NOT_DISPATCHED
from models import Action, Model, Profile, Schedule, Title
from native_timer import native_timer
from preview import Preview
from services import Services


class ProfileName(Model):
    name: Title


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
        return services.overview()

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
    async def create_schedule(body: Schedule):
        return services.library.create_schedule(body)

    @app.patch(api + "/schedules/{id}")
    async def update_schedule(id: str, body: Schedule):
        return services.library.update_schedule(id, body)

    @app.post(api + "/schedules/{id}/skip")
    async def skip_schedule(id: str):
        return services.library.toggle_skip(id)

    @app.delete(api + "/schedules/{id}")
    async def delete_schedule(id: str):
        services.library.delete_schedule(id)
        return {"ok": True}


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

"""The HTTP interface, one function for each subject."""

from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from local_home.contracts import Json
from local_home.errors import Conflict
from local_home.household_schedules import change_schedule
from local_home.refusals import NOT_DISPATCHED

from . import lan
from .backup_service import Backup, export_backup, restore_backup
from .boundary import Access
from .models import Action, DeviceDetails, Display, Group, Mac, Schedule, Timer, Timers, validate_action
from .services import Services


def _health(app: FastAPI, services: Services, preflight: bool) -> Json:
    return {
        "service": "tadiran-climate",
        "version": app.version,
        "timezone": "Asia/Jerusalem",
        "preflight": preflight,
        **services.health(),
        "online": sum(d["online"] for d in services.controller.devices()),
        "websocket_clients": len(services.clients),
    }


def register_overview_routes(app: FastAPI, services: Services, *, preflight: bool) -> None:
    @app.get("/api/health")
    @app.get("/health/homehub", include_in_schema=False)
    async def health():
        return _health(app, services, preflight)

    @app.get("/api/overview")
    async def overview():
        return services.snapshot()


def _checked(action: dict[str, int]) -> dict[str, int]:
    validate_action(action)
    return action


def register_device_routes(app: FastAPI, services: Services) -> None:
    @app.get("/api/devices")
    async def devices():
        return services.controller.devices()

    @app.get("/api/devices/{id}")
    async def get_device(id: Mac):
        return services.device(id)

    @app.get("/api/devices/{id}/capabilities")
    async def capabilities(id: Mac):
        d = services.device(id)
        return {"controls": d["capabilities"], "native_schedules": d["native_schedules"]}

    @app.patch("/api/devices/{id}")
    async def update_device(id: Mac, request: DeviceDetails):
        services.device(id)
        services.save("devices", id, {**services.saved(id), **request.model_dump()})
        return services.device(id)

    @app.delete("/api/devices/{id}")
    async def hide_device(id: Mac):
        services.device(id)
        services.controller.override(id)
        async with services.controller.locks[id]:
            affected = []
            with services.store.transaction():
                services.store.put("devices", id, {**services.saved(id), "hidden": True})
                for schedule_id, item in services.store.all("schedules").items():
                    if id in item["devices"]:
                        # Keep the rule and its associations so it can be reviewed and resumed.
                        services.store.put(
                            "schedules", schedule_id, {**item, "enabled": False, "revision": str(uuid4())}
                        )
                        affected.append(schedule_id)
            services.controller.sessions.pop(id, None)
            services.controller.current.pop(id, None)
        services.controller.changed()
        return {"ok": True, "paused_schedules": affected}

    @app.patch("/api/devices/{id}/state")
    async def set_state(id: Mac, action: Action):
        services.device(id)
        return await services.controller.manual(id, _checked(action))

    @app.patch("/api/devices/{id}/timer")
    async def set_timer(id: Mac, timer: Timer):
        services.device(id)
        return await services.controller.manual_timer(id, timer.minutes)

    @app.put("/api/devices/{id}/auto-off")
    async def set_auto_off(id: Mac, timer: Timer):
        services.save("devices", id, {**services.saved(id), "auto_off": timer.minutes})
        return services.device(id)

    @app.post("/api/discovery")
    async def discover(body: dict[str, str]):
        if services.controller.scan_lock.locked():
            raise HTTPException(409, "כבר מתבצע חיפוש ברשת", NOT_DISPATCHED)
        try:
            return await services.controller.scan(body.get("ip"))
        except lan.ERRORS:
            raise HTTPException(422, "לא התקבלה תשובת GREE מכתובת הרשת שסופקה") from None


def register_schedule_routes(app: FastAPI, services: Services) -> None:
    @app.get("/api/schedules")
    async def list_schedules():
        return services.schedules.list()

    @app.get("/api/schedules/history")
    async def history():
        return services.store.receipts()

    @app.post("/api/schedules")
    async def create_schedule(request: Schedule, mutation: UUID | None = None):
        return change_schedule(
            services.store,
            None,
            None,
            mutation,
            request.model_dump(mode="json"),
            lambda: services.schedules.create(request),
        )

    @app.patch("/api/schedules/{id}")
    async def update_schedule(id: str, request: Schedule, expected: str | None = None):
        return change_schedule(
            services.store,
            id,
            expected,
            None,
            {},
            lambda: services.schedules.update(id, request),
        )

    @app.post("/api/schedules/{id}/skip")
    async def skip_schedule(id: str, expected: str | None = None):
        def perform() -> Json:
            services.schedules.toggle_skip(id)
            return {"ok": True}

        return change_schedule(
            services.store,
            id,
            expected,
            None,
            {},
            perform,
        )

    @app.delete("/api/schedules/{id}")
    async def delete_schedule(id: str, expected: str | None = None):
        def perform() -> Json:
            services.schedules.delete(id)
            return {"ok": True}

        return change_schedule(
            services.store,
            id,
            expected,
            None,
            {},
            perform,
        )

    @app.post("/api/schedule-batch")
    async def batch_schedules(enabled: bool):
        services.schedules.set_all_enabled(enabled)
        return {"ok": True}


def register_group_routes(app: FastAPI, services: Services, access: Access) -> None:
    @app.get("/api/groups")
    async def list_groups():
        return services.groups.list()

    @app.post("/api/groups")
    async def create_group(model: Group):
        return services.groups.create(model)

    @app.patch("/api/groups/{id}")
    async def update_group(id: str, model: Group):
        return services.groups.update(id, model)

    @app.delete("/api/groups/{id}")
    async def delete_group(id: str):
        services.groups.delete(id)
        return {"ok": True}

    @app.post("/api/groups/{id}/execute")
    async def execute_group(id: str, request: Request, retry: list[Mac] | None = None, revision: str | None = None):
        # A page always knows which version of the scene it displayed.
        if revision is None and not access.script(request.headers) and services.store.get("groups", id):
            raise Conflict("הדף אינו מעודכן. רעננו אותו והפעילו את התרחיש שוב.")
        return await services.groups.execute(id, retry, revision)

    @app.post("/api/power")
    async def bulk(action: Group):
        return await services.groups.apply(action)


def register_settings_routes(app: FastAPI, services: Services, *, preflight: bool) -> None:
    @app.put("/api/display")
    async def update_display(model: Display):
        services.save("settings", "display", model.model_dump())
        return {"ok": True}

    @app.put("/api/timers")
    async def update_timers(model: Timers):
        services.save("settings", "timers", {"minutes": sorted(set(model.minutes))})
        return {"ok": True}

    @app.get("/api/diagnostics")
    async def diagnostics():
        return {
            **_health(app, services, preflight),
            "discovery": services.controller.last_scan,
            "networks": lan.networks(),
            "devices": [
                {
                    "name": d["name"],
                    "id": d["id"][-6:],
                    "ip": d["ip"],
                    "online": d["online"],
                    "firmware": d["firmware"],
                    "version": d["version"],
                    "last_seen": d["last_seen"],
                    "capabilities": d["capabilities"],
                    "native_schedules": d["native_schedules"],
                }
                for d in services.controller.devices()
            ],
        }

    @app.get("/api/backup")
    async def backup():
        return JSONResponse(
            export_backup(
                services.controller,
                services.schedules,
                services.groups,
                services.snapshot()["display"],
                services.timers(),
            ),
            headers={"Content-Disposition": 'attachment; filename="climate-backup.json"'},
        )

    @app.post("/api/backup")
    async def restore(backup: Backup):
        restore_backup(services.store, services.controller, services.schedules, backup)
        return {"ok": True}

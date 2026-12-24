"""The parts of the application: its lifetime, and the routes that control the lamp."""

import asyncio
import msvcrt
from contextlib import asynccontextmanager, nullcontext, suppress

from fastapi.responses import JSONResponse

from control import Controller, Schedule, Store, actions_conflict, is_shutdown, schedule_definition
from events import register_events
from local_home.errors import Conflict, Invalid, NotFound
from local_home.household_schedules import HouseholdSchedules
from local_home.scheduler import Scheduler
from local_home.supervision import Worker, stop_workers
from preview import Preview
from routes import (
    register_backup_routes,
    register_device_routes,
    register_native_routes,
    register_preview_routes,
    register_profile_routes,
    register_schedule_routes,
)
from services import Services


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


def register_refusals(app):
    def refusal(status):
        async def respond(_request, error):
            return JSONResponse({"detail": str(error)}, status)

        return respond

    for kind, status in ((Invalid, 422), (NotFound, 404), (Conflict, 409)):
        app.add_exception_handler(kind, refusal(status))


def register_controls(app, api, access):
    services = Services(app)
    preview = Preview(services)
    app.state.restore_preview = preview.restore
    register_refusals(app)
    register_preview_routes(app, api, preview)
    register_device_routes(app, api, services)
    register_native_routes(app, api, services)
    register_profile_routes(app, api, services)
    register_schedule_routes(app, api, services)
    register_backup_routes(app, api, services)
    register_events(app, services, access)

from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from pathlib import Path
from time import time

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from local_home.household_schedules import HouseholdSchedules
from local_home.navigation import home_redirect
from local_home.request_log import RequestLog
from local_home.supervision import Worker, stop_workers

from . import scheduler
from .boundary import COOKIE, Access, register_boundary, register_refusals
from .controller import Controller
from .events import register_events
from .group_service import Groups
from .models import Schedule
from .routes import (
    register_device_routes,
    register_group_routes,
    register_overview_routes,
    register_schedule_routes,
    register_settings_routes,
)
from .schedule_service import Schedules
from .services import Services
from .store import Store
from .timer_sync import TimerSync

VERSION = "0.1.1"

type Lifespan = Callable[[FastAPI], AbstractAsyncContextManager[None]]


def service_lifespan(data: Path, services: Services, *, preflight: bool) -> Lifespan:
    workers = services.workers

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        services.store = Store(data)
        workers.clear()
        try:
            services.controller = Controller(services.store, TimerSync(data.parent, services.store))
            services.schedules = Schedules(services.store, services.controller)
            services.groups = Groups(services.store, services.controller)
            services.store.prune(time() - 90 * 86400)
            household = HouseholdSchedules(
                data.parent,
                services.store,
                services.controller,
                lambda form, devices: scheduler.normalize(Schedule(**form, devices=devices)),
            )
            engine = scheduler.Scheduler(services.store, services.controller, household)
            if not preflight:
                workers.append(Worker("scheduler", engine.run, 5, services.controller.changed))
                workers.append(Worker("discovery", services.controller.discovery_loop, 90, services.controller.changed))
                workers.append(Worker("polling", services.controller.poll_loop, 45, services.controller.changed))
                workers.append(Worker("timers", services.controller.timer_loop, 45, services.controller.changed))
            yield
        finally:
            try:
                await stop_workers(workers)
            finally:
                services.store.db.close()

    return lifespan


def create_app(
    data: Path, frontend: Path, port: int, api_key: str | None = None, *, preflight: bool = False
) -> FastAPI:
    access = Access(port, api_key)
    services = Services()
    app = FastAPI(
        title="Tadiran Smart Climate",
        version=VERSION,
        docs_url=None,
        redoc_url=None,
        lifespan=service_lifespan(data, services, preflight=preflight),
    )
    register_boundary(app, access, preflight=preflight)
    app.add_middleware(RequestLog)
    register_refusals(app)
    register_overview_routes(app, services, preflight=preflight)
    register_device_routes(app, services)
    register_schedule_routes(app, services)
    register_group_routes(app, services, access)
    register_settings_routes(app, services, preflight=preflight)
    register_events(app, services, access, preflight=preflight)
    register_pages(app, frontend, access)
    return app


def register_pages(app: FastAPI, frontend: Path, access: Access) -> None:
    @app.get("/")
    async def index() -> FileResponse:
        response = FileResponse(frontend / "index.html")
        response.set_cookie(COOKIE, access.session, httponly=True, samesite="strict")
        return response

    app.add_api_route("/home", home_redirect, methods=["GET", "HEAD"], include_in_schema=False)

    @app.get("/climate.webmanifest")
    async def manifest() -> FileResponse:
        return FileResponse(frontend / "climate.webmanifest")

    @app.get("/climate-icon.png")
    async def icon() -> FileResponse:
        return FileResponse(frontend / "climate-icon.png")

    if (frontend / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=frontend / "assets"), name="assets")

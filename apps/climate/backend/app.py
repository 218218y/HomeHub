import asyncio
import hmac
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from time import monotonic, time
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request, Response, WebSocket
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from local_home.navigation import home_redirect, shortcut_frame_ancestor
from local_home.supervision import Worker, service_health, stop_workers
from starlette.websockets import WebSocketDisconnect

from . import lan, scheduler
from .backup_service import Backup, export_backup, restore_backup
from .controller import Controller
from .errors import Conflict, Invalid, NotFound
from .group_service import Groups
from .models import Action, DeviceDetails, Display, Group, InvalidAction, Mac, Schedule, validate_action
from .schedule_service import Schedules
from .store import Store

VERSION = "0.1.1"
COOKIE = "tadiran_climate_session"
# Goes only on a refusal made before any command could have left for a device. A page
# tells the user "not sent" on the strength of this header and of nothing else.
NOT_DISPATCHED = {"X-HomeHub-Dispatch": "none"}


def create_app(data: Path, frontend: Path, port: int, api_key: str | None = None, *, preflight=False):
    session = secrets.token_urlsafe(32)
    host = f"127.0.0.1:{port}"
    origin = "http://" + host
    clients = set()
    limits = {}
    store: Store
    controller: Controller
    schedule_service: Schedules
    group_service: Groups
    workers = []

    @asynccontextmanager
    async def lifespan(_app):
        nonlocal store, controller, schedule_service, group_service
        store = Store(data)
        workers.clear()
        try:
            controller = Controller(store)
            schedule_service = Schedules(store, controller)
            group_service = Groups(store, controller)
            store.prune(time() - 90 * 86400)
            engine = scheduler.Scheduler(store, controller)
            if not preflight:
                workers.append(Worker("scheduler", engine.run, 5, controller.changed))
                workers.append(Worker("discovery", controller.discovery_loop, 90, controller.changed))
                workers.append(Worker("polling", controller.poll_loop, 45, controller.changed))
            yield
        finally:
            try:
                await stop_workers(workers)
            finally:
                store.db.close()

    app = FastAPI(title="Tadiran Smart Climate", version=VERSION, docs_url=None, redoc_url=None,
                  lifespan=lifespan)

    def equal(candidate, expected):
        return bool(candidate and expected and hmac.compare_digest(candidate.encode(), expected.encode()))

    def script(headers):
        return equal(headers.get("authorization"), f"Bearer {api_key}" if api_key else None)

    def authorized(headers, cookies):
        return equal(cookies.get(COOKIE), session) or equal(headers.get("authorization"), f"Bearer {api_key}" if api_key else None)

    @app.middleware("http")
    async def protect(request: Request, call_next):
        if request.headers.get("host") != host:
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if preflight and (request.method != "GET" or request.url.path != "/health/homehub"):
            return Response(status_code=403, headers=NOT_DISPATCHED)
        if request.url.path.startswith("/api/") or request.url.path == "/openapi.json":
            if not authorized(request.headers, request.cookies):
                return JSONResponse({"detail": "יש לפתוח מחדש את דף האפליקציה"}, 401, NOT_DISPATCHED)
            if request.method not in ("GET", "HEAD"):
                supplied_origin = request.headers.get("origin")
                if (supplied_origin and supplied_origin != origin) or (
                    not script(request.headers) and (supplied_origin != origin or request.headers.get("x-climate-client") != "web")
                ):
                    return JSONResponse({"detail": "מקור הבקשה אינו מורשה"}, 403, NOT_DISPATCHED)
                length = request.headers.get("content-length", "0")
                if not length.isdecimal() or int(length) > 512 * 1024 or request.headers.get("transfer-encoding"):
                    return Response(status_code=413, headers=NOT_DISPATCHED)
                now = monotonic()
                key = "discovery" if request.url.path == "/api/discovery" else "control"
                span, cap = (15, 3) if key == "discovery" else (10, 40)
                recent = [stamp for stamp in limits.get(key, []) if now - stamp < span]
                if len(recent) >= cap:
                    return JSONResponse({"detail": "יותר מדי בקשות. נסו בעוד מספר שניות."}, 429, NOT_DISPATCHED)
                limits[key] = [*recent, now]
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        ancestor = shortcut_frame_ancestor(request)
        if ancestor == "'none'":
            response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "same-origin"
        if request.url.path.startswith("/api/") or request.url.path == "/":
            response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
            f"connect-src 'self' ws://{host}; object-src 'none'; base-uri 'none'; frame-ancestors {ancestor}"
        )
        return response

    def refusal(status, headers):
        async def respond(_request, error):
            return JSONResponse({"detail": str(error)}, status, headers)
        return respond

    for kind, status in ((InvalidAction, 422), (Invalid, 422), (NotFound, 404), (Conflict, 409)):
        app.add_exception_handler(kind, refusal(status, NOT_DISPATCHED))
    # Any other ValueError may come from code that had already started a command.
    app.add_exception_handler(ValueError, refusal(422, None))

    @app.exception_handler(RequestValidationError)
    async def unreadable_request(request: Request, error: RequestValidationError):
        response = await request_validation_exception_handler(request, error)
        response.headers.update(NOT_DISPATCHED)
        return response

    def device(id):
        entry = controller.device(id)
        if not entry:
            raise HTTPException(404, "המזגן לא נמצא", NOT_DISPATCHED)
        return entry

    def checked_action(action):
        validate_action(action)
        return action

    def snapshot():
        return {"devices": controller.devices(), "schedules": schedule_service.list(), "groups": group_service.list(),
                "display": store.get("settings", "display") or Display().model_dump(),
                "discovery": controller.last_scan, "health": service_health(store, workers),
                "history": [item for item in store.receipts() if "schedule" in item]}

    def save(table, id, body):
        with store.transaction():
            store.put(table, id, body)
        controller.changed()

    @app.get("/api/health")
    @app.get("/health/homehub", include_in_schema=False)
    async def health():
        return {"service": "tadiran-climate", "version": VERSION, "timezone": "Asia/Jerusalem",
                "preflight": preflight, **service_health(store, workers),
                "online": sum(d["online"] for d in controller.devices()), "websocket_clients": len(clients)}

    @app.get("/api/overview")
    async def overview():
        return snapshot()

    @app.get("/api/devices")
    async def devices():
        return controller.devices()

    @app.get("/api/devices/{id}")
    async def get_device(id: Mac):
        return device(id)

    @app.get("/api/devices/{id}/capabilities")
    async def capabilities(id: Mac):
        d = device(id)
        return {"controls": d["capabilities"], "native_schedules": d["native_schedules"]}

    @app.patch("/api/devices/{id}")
    async def update_device(id: Mac, request: DeviceDetails):
        device(id)
        save("devices", id, {**store.get("devices", id), **request.model_dump()})
        return device(id)

    @app.delete("/api/devices/{id}")
    async def hide_device(id: Mac):
        device(id)
        controller.override(id)
        async with controller.locks[id]:
            affected = []
            with store.transaction():
                store.put("devices", id, {**store.get("devices", id), "hidden": True})
                for schedule_id, item in store.all("schedules").items():
                    if id in item["devices"]:
                        # Keep the rule and its associations so it can be reviewed and resumed.
                        store.put("schedules", schedule_id, {**item, "enabled": False, "revision": str(uuid4())})
                        affected.append(schedule_id)
            controller.sessions.pop(id, None)
            controller.current.pop(id, None)
        controller.changed()
        return {"ok": True, "paused_schedules": affected}

    @app.patch("/api/devices/{id}/state")
    async def set_state(id: Mac, action: Action):
        device(id)
        return await controller.manual(id, checked_action(action))

    @app.post("/api/discovery")
    async def discover(body: dict[str, str]):
        if controller.scan_lock.locked():
            raise HTTPException(409, "כבר מתבצע חיפוש ברשת", NOT_DISPATCHED)
        try:
            return await controller.scan(body.get("ip"))
        except lan.ERRORS:
            raise HTTPException(422, "לא התקבלה תשובת GREE מכתובת הרשת שסופקה") from None

    @app.get("/api/schedules")
    async def list_schedules():
        return schedule_service.list()

    @app.get("/api/schedules/history")
    async def history():
        return store.receipts()

    @app.post("/api/schedules")
    async def create_schedule(request: Schedule):
        return schedule_service.create(request)

    @app.patch("/api/schedules/{id}")
    async def update_schedule(id: str, request: Schedule):
        return schedule_service.update(id, request)

    @app.post("/api/schedules/{id}/skip")
    async def skip_schedule(id: str):
        schedule_service.toggle_skip(id)
        return {"ok": True}

    @app.delete("/api/schedules/{id}")
    async def delete_schedule(id: str):
        schedule_service.delete(id)
        return {"ok": True}

    @app.post("/api/schedule-batch")
    async def batch_schedules(enabled: bool):
        schedule_service.set_all_enabled(enabled)
        return {"ok": True}

    @app.get("/api/groups")
    async def list_groups():
        return group_service.list()

    @app.post("/api/groups")
    async def create_group(model: Group):
        return group_service.create(model)

    @app.patch("/api/groups/{id}")
    async def update_group(id: str, model: Group):
        return group_service.update(id, model)

    @app.delete("/api/groups/{id}")
    async def delete_group(id: str):
        group_service.delete(id)
        return {"ok": True}

    @app.post("/api/groups/{id}/execute")
    async def execute_group(id: str, request: Request, retry: list[Mac] | None = None, revision: str | None = None):
        # A page always knows which version of the scene it displayed.
        if revision is None and not script(request.headers) and store.get("groups", id):
            raise Conflict("הדף אינו מעודכן. רעננו אותו והפעילו את התרחיש שוב.")
        return await group_service.execute(id, retry, revision)

    @app.post("/api/power")
    async def bulk(action: Group):
        return await group_service.apply(action)

    @app.put("/api/display")
    async def update_display(model: Display):
        save("settings", "display", model.model_dump())
        return {"ok": True}

    @app.get("/api/diagnostics")
    async def diagnostics():
        return {**await health(), "discovery": controller.last_scan, "networks": lan.networks(),
                "devices": [{"name": d["name"], "id": d["id"][-6:], "ip": d["ip"], "online": d["online"],
                             "firmware": d["firmware"], "version": d["version"], "last_seen": d["last_seen"],
                             "capabilities": d["capabilities"], "native_schedules": d["native_schedules"]}
                            for d in controller.devices()]}

    @app.get("/api/backup")
    async def backup():
        return JSONResponse(export_backup(controller, schedule_service, group_service, snapshot()["display"]),
                            headers={"Content-Disposition": 'attachment; filename="climate-backup.json"'})

    @app.post("/api/backup")
    async def restore(backup: Backup):
        restore_backup(store, controller, schedule_service, backup)
        return {"ok": True}

    @app.websocket("/api/events")
    async def events(websocket: WebSocket):
        if (preflight or websocket.headers.get("host") != host or websocket.headers.get("origin") != origin or
            not authorized(websocket.headers, websocket.cookies) or len(clients) >= 20):
            await websocket.close(1008)
            return
        event = asyncio.Event()
        clients.add(websocket)
        controller.events.add(event)
        await websocket.accept()
        receive = asyncio.create_task(websocket.receive())
        try:
            while not receive.done():
                event.clear()
                await websocket.send_json(snapshot())
                wait = asyncio.create_task(event.wait())
                try:
                    await asyncio.wait({receive, wait}, timeout=20, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    wait.cancel()
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass
        finally:
            receive.cancel()
            clients.discard(websocket)
            controller.events.discard(event)

    @app.get("/")
    async def index():
        response = FileResponse(frontend / "index.html")
        response.set_cookie(COOKIE, session, httponly=True, samesite="strict")
        return response

    app.add_api_route("/home", home_redirect, methods=["GET", "HEAD"], include_in_schema=False)

    @app.get("/climate.webmanifest")
    async def manifest():
        return FileResponse(frontend / "climate.webmanifest")

    @app.get("/climate-icon.png")
    async def icon():
        return FileResponse(frontend / "climate-icon.png")

    if (frontend / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=frontend / "assets"), name="assets")
    return app

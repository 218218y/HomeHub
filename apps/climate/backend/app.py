import asyncio
import hashlib
import hmac
import json
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from time import monotonic, time
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request, Response, WebSocket
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from local_home.command_state import command_outcome
from local_home.navigation import home_redirect, shortcut_frame_ancestor
from local_home.supervision import Worker, service_health, stop_workers
from pydantic import BaseModel, Field
from starlette.websockets import WebSocketDisconnect

from . import lan, scheduler
from .controller import Controller
from .models import Action, DeviceDetails, Display, Group, Mac, Schedule, validate_action
from .store import Store

VERSION = "0.1.1"
COOKIE = "tadiran_climate_session"


def group_revision(group):
    """Identify the exact commands a group would send, so a client can refuse a changed one."""
    canonical = json.dumps(group["actions"], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()[:32]


class Backup(BaseModel):
    version: int
    display: Display
    devices: dict[Mac, DeviceDetails] = Field(max_length=200)
    schedules: list[Schedule] = Field(max_length=500)
    groups: list[Group] = Field(max_length=250)


def create_app(data: Path, frontend: Path, port: int, api_key: str | None = None, *, preflight=False):
    session = secrets.token_urlsafe(32)
    host = f"127.0.0.1:{port}"
    origin = "http://" + host
    clients = set()
    limits = {}
    store: Store
    controller: Controller
    workers = []

    @asynccontextmanager
    async def lifespan(_app):
        nonlocal store, controller
        store = Store(data)
        workers.clear()
        try:
            controller = Controller(store)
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

    def authorized(headers, cookies):
        return equal(cookies.get(COOKIE), session) or equal(headers.get("authorization"), f"Bearer {api_key}" if api_key else None)

    @app.middleware("http")
    async def protect(request: Request, call_next):
        if request.headers.get("host") != host:
            return Response(status_code=403)
        if preflight and (request.method != "GET" or request.url.path != "/health/homehub"):
            return Response(status_code=403)
        if request.url.path.startswith("/api/") or request.url.path == "/openapi.json":
            if not authorized(request.headers, request.cookies):
                return JSONResponse({"detail": "יש לפתוח מחדש את דף האפליקציה"}, 401)
            if request.method not in ("GET", "HEAD"):
                supplied_origin = request.headers.get("origin")
                trusted_script = equal(request.headers.get("authorization"), f"Bearer {api_key}" if api_key else None)
                if (supplied_origin and supplied_origin != origin) or (
                    not trusted_script and (supplied_origin != origin or request.headers.get("x-climate-client") != "web")
                ):
                    return JSONResponse({"detail": "מקור הבקשה אינו מורשה"}, 403)
                length = request.headers.get("content-length", "0")
                if not length.isdecimal() or int(length) > 512 * 1024 or request.headers.get("transfer-encoding"):
                    return Response(status_code=413)
                now = monotonic()
                key = "discovery" if request.url.path == "/api/discovery" else "control"
                span, cap = (15, 3) if key == "discovery" else (10, 40)
                recent = [stamp for stamp in limits.get(key, []) if now - stamp < span]
                if len(recent) >= cap:
                    return JSONResponse({"detail": "יותר מדי בקשות. נסו בעוד מספר שניות."}, 429)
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

    @app.exception_handler(ValueError)
    async def invalid(_request, error):
        return JSONResponse({"detail": str(error)}, 422)

    def device(id):
        entry = controller.device(id)
        if not entry:
            raise HTTPException(404, "המזגן לא נמצא")
        return entry

    def checked_action(action):
        validate_action(action)
        return action

    def schedules():
        return [describe(id, item) for id, item in store.all("schedules").items()]

    def describe(id, item):
        upcoming = scheduler.next_run(item, max(time(), item["cursor"]))
        if upcoming and upcoming[0] == item.get("skip"):
            upcoming = scheduler.next_run(item, upcoming[0])
        clean = {k: v for k, v in item.items() if k not in {"cursor", "revision", "skip"}}
        return {"id": id, "source": "local", **clean,
                "next": upcoming[0] if upcoming else None, "next_action": upcoming[1] if upcoming else None,
                "skipping": bool(item.get("skip"))}

    def groups():
        return [{"id": id, **item, "revision": group_revision(item)} for id, item in store.all("groups").items()]

    def snapshot():
        return {"devices": controller.devices(), "schedules": schedules(), "groups": groups(),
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
            raise HTTPException(409, "כבר מתבצע חיפוש ברשת")
        try:
            return await controller.scan(body.get("ip"))
        except lan.ERRORS:
            raise HTTPException(422, "לא התקבלה תשובת GREE מכתובת הרשת שסופקה") from None

    @app.get("/api/schedules")
    async def list_schedules():
        return schedules()

    @app.get("/api/schedules/history")
    async def history():
        return store.receipts()

    def validate_schedule(model, id=None, existing=None):
        item = scheduler.normalize(model)
        if existing is None and (item["enabled"] or id is None):
            if not all(controller.device(d) for d in item["devices"]):
                raise HTTPException(404, "אחד המזגנים בתזמון אינו זמין ברשימת ההתקנים")
        peers = store.all("schedules") if existing is None else existing
        for other_id, other in peers.items():
            if other_id != id and scheduler.conflicting(item, other) and scheduler.next_run(other, time()):
                raise HTTPException(409, f'התזמון מתנגש עם ״{other["name"]}״')
        return {**item, "cursor": time(), "revision": str(uuid4()), "skip": None}

    @app.post("/api/schedules")
    async def create_schedule(request: Schedule):
        id = str(uuid4())
        item = validate_schedule(request, id)
        if request.kind == "once" and not scheduler.next_run({**item, "enabled": True, "paused_until": None}, time()):
            raise HTTPException(422, "בחרו מועד עתידי")
        save("schedules", id, item)
        return describe(id, item)

    def saved_schedule(id):
        item = store.get("schedules", id)
        if not item:
            raise HTTPException(404, "התזמון לא נמצא")
        return item

    @app.patch("/api/schedules/{id}")
    async def update_schedule(id: str, request: Schedule):
        saved_schedule(id)
        item = validate_schedule(request, id)
        save("schedules", id, item)
        return describe(id, item)

    @app.post("/api/schedules/{id}/skip")
    async def skip_schedule(id: str):
        item = saved_schedule(id)
        run = scheduler.next_run(item, max(item["cursor"], time()))
        if not run:
            raise HTTPException(409, "אין ביצוע עתידי לדילוג")
        save("schedules", id, {**item, "skip": None if item.get("skip") == run[0] else run[0]})
        return {"ok": True}

    @app.delete("/api/schedules/{id}")
    async def delete_schedule(id: str):
        saved_schedule(id)
        with store.transaction():
            store.remove("schedules", id)
        controller.changed()
        return {"ok": True}

    @app.post("/api/schedule-batch")
    async def batch_schedules(enabled: bool):
        items = store.all("schedules")
        replacement = {}
        for id, item in items.items():
            clean = {k: v for k, v in item.items() if k not in {"cursor", "revision", "skip"}}
            replacement[id] = {**clean, "enabled": enabled}
        with store.transaction():
            for id, item in replacement.items():
                store.put("schedules", id, validate_schedule(Schedule(**item), id, replacement))
        controller.changed()
        return {"ok": True}

    @app.get("/api/groups")
    async def list_groups():
        return groups()

    def check_group(model):
        for id, action in model.actions.items():
            device(id)
            checked_action(action)
        return model.model_dump()

    @app.post("/api/groups")
    async def create_group(model: Group):
        id = str(uuid4())
        save("groups", id, check_group(model))
        return {"id": id}

    def saved_group(id):
        group = store.get("groups", id)
        if not group:
            raise HTTPException(404, "התרחיש לא נמצא")
        return group

    @app.patch("/api/groups/{id}")
    async def update_group(id: str, model: Group):
        saved_group(id)
        save("groups", id, check_group(model))
        return {"id": id}

    @app.delete("/api/groups/{id}")
    async def delete_group(id: str):
        saved_group(id)
        with store.transaction():
            store.remove("groups", id)
        controller.changed()
        return {"ok": True}

    @app.post("/api/groups/{id}/execute")
    async def execute_group(id: str, retry: list[Mac] | None = None, revision: str | None = None):
        saved = saved_group(id)
        if revision is not None and revision != group_revision(saved):
            raise HTTPException(409, "התרחיש השתנה מאז שהוצג. בדקו את הפעולות שלו והפעילו אותו מחדש.")
        actions = saved["actions"]
        async def run(d, action):
            if controller.device(d):
                return await controller.manual(d, action)
            return {"device": d, "status": "unsupported", "outcome": command_outcome("unsupported")}
        return await asyncio.gather(*(run(d, act) for d, act in actions.items() if retry is None or d in retry))

    @app.post("/api/power")
    async def bulk(action: Group):
        actions = check_group(action)["actions"]
        return await asyncio.gather(*(controller.manual(d, act) for d, act in actions.items()))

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
        device_details = {d["id"]: {k: d[k] for k in ("name", "area", "favorite")} for d in controller.devices()}
        return JSONResponse({"version": 1, "display": snapshot()["display"], "devices": device_details,
                             "schedules": [{k: v for k, v in s.items() if k not in
                                            {"id", "source", "next", "next_action", "skipping"}} for s in schedules()],
                             "groups": [{k: v for k, v in g.items() if k not in {"id", "revision"}} for g in groups()]},
                            headers={"Content-Disposition": 'attachment; filename="climate-backup.json"'})

    @app.post("/api/backup")
    async def restore(backup: Backup):
        if backup.version != 1:
            raise HTTPException(422, "גרסת גיבוי אינה נתמכת")
        items = {str(uuid4()): scheduler.normalize(s) for s in backup.schedules}
        scheduled = {id: validate_schedule(Schedule(**s), id, items) for id, s in items.items()}
        for group in backup.groups:
            for act in group.actions.values():
                checked_action(act)
        with store.transaction():
            for table in ("schedules", "groups"):
                for id in store.all(table):
                    store.remove(table, id)
            for id, details in backup.devices.items():
                prior = store.get("devices", id)
                pending = {"ip": "", "version": 1, "model": "", "firmware": ""}
                store.put("devices", id, {**(prior or pending), **details.model_dump()})
            for id, item in scheduled.items():
                store.put("schedules", id, item)
            for group in backup.groups:
                store.put("groups", str(uuid4()), group.model_dump())
            store.put("settings", "display", backup.display.model_dump())
        controller.changed()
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

"""What the routes work with. FastAPI fills it before it accepts requests."""

from fastapi import HTTPException, WebSocket

from local_home.contracts import Json
from local_home.refusals import NOT_DISPATCHED
from local_home.supervision import Worker, service_health

from .controller import Controller
from .group_service import Groups
from .models import Display, Timers
from .schedule_service import Schedules
from .store import Store


class Services:
    store: Store
    controller: Controller
    schedules: Schedules
    groups: Groups

    def __init__(self) -> None:
        self.workers: list[Worker] = []
        self.clients: set[WebSocket] = set()

    def device(self, id: str) -> Json:
        entry = self.controller.device(id)
        if not entry:
            raise HTTPException(404, "המזגן לא נמצא", NOT_DISPATCHED)
        return entry

    def saved(self, id: str) -> Json:
        """The device as it is kept, without what it reports now."""
        entry = self.store.get("devices", id)
        if entry is None:
            raise HTTPException(404, "המזגן לא נמצא", NOT_DISPATCHED)
        return entry

    def timers(self) -> Timers:
        return Timers(**(self.store.get("settings", "timers") or {}))

    def health(self) -> Json:
        return service_health(self.store, self.workers)

    def snapshot(self) -> Json:
        return {
            "devices": self.controller.devices(),
            "schedules": self.schedules.list(),
            "groups": self.groups.list(),
            "display": self.store.get("settings", "display") or Display().model_dump(),
            "timers": self.timers().minutes,
            "discovery": self.controller.last_scan,
            "health": self.health(),
            "history": [item for item in self.store.receipts() if "schedule" in item],
        }

    def save(self, table: str, id: str, body: Json) -> None:
        with self.store.transaction():
            self.store.put(table, id, body)
        self.controller.changed()

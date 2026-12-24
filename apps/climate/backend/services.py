"""What the routes work with. FastAPI fills it before it accepts requests."""

from fastapi import HTTPException

from local_home.supervision import service_health

from .boundary import NOT_DISPATCHED
from .controller import Controller
from .group_service import Groups
from .models import Display
from .schedule_service import Schedules
from .store import Store


class Services:
    store: Store
    controller: Controller
    schedules: Schedules
    groups: Groups

    def __init__(self):
        self.workers: list = []
        self.clients: set = set()

    def device(self, id):
        entry = self.controller.device(id)
        if not entry:
            raise HTTPException(404, "המזגן לא נמצא", NOT_DISPATCHED)
        return entry

    def health(self):
        return service_health(self.store, self.workers)

    def snapshot(self):
        return {
            "devices": self.controller.devices(),
            "schedules": self.schedules.list(),
            "groups": self.groups.list(),
            "display": self.store.get("settings", "display") or Display().model_dump(),
            "discovery": self.controller.last_scan,
            "health": self.health(),
            "history": [item for item in self.store.receipts() if "schedule" in item],
        }

    def save(self, table, id, body):
        with self.store.transaction():
            self.store.put(table, id, body)
        self.controller.changed()

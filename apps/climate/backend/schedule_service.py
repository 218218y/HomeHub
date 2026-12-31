"""Saved schedules: validation against their peers, preview of the next run, and edits."""

from collections.abc import Mapping
from time import time
from uuid import uuid4

from local_home.contracts import Json
from local_home.errors import Conflict, Invalid, NotFound
from local_home.household_schedules import edit_version, schedule_source

from . import scheduler
from .controller import Controller
from .models import Schedule
from .store import Store

PRIVATE = {"cursor", "revision", "skip"}


class Schedules:
    def __init__(self, store: Store, controller: Controller) -> None:
        self.store = store
        self.controller = controller

    def describe(self, id: str, item: Json) -> Json:
        upcoming = scheduler.next_run(item, max(time(), item["cursor"]))
        if upcoming and upcoming[0] == item.get("skip"):
            upcoming = scheduler.next_run(item, upcoming[0])
        clean = {k: v for k, v in item.items() if k not in PRIVATE}
        return {
            "id": id,
            "source": schedule_source(self.store, id),
            **clean,
            "next": upcoming[0] if upcoming else None,
            "next_action": upcoming[1] if upcoming else None,
            "editVersion": edit_version(item),
            "skipping": bool(item.get("skip")),
        }

    def list(self) -> list[Json]:
        return [self.describe(id, item) for id, item in self.store.all("schedules").items()]

    def prepare(self, model: Schedule, id: str | None = None, existing: Mapping[str, Json] | None = None) -> Json:
        item = scheduler.normalize(model)
        if existing is None and (item["enabled"] or id is None):
            if not all(self.controller.device(d) for d in item["devices"]):
                raise NotFound("אחד המזגנים בתזמון אינו זמין ברשימת ההתקנים")
        peers = self.store.all("schedules") if existing is None else existing
        for other_id, other in peers.items():
            if other_id != id and scheduler.conflicting(item, other) and scheduler.next_run(other, time()):
                raise Conflict(f"התזמון מתנגש עם ״{other['name']}״")
        return {**item, "cursor": time(), "revision": str(uuid4()), "skip": None}

    def _save(self, id: str, item: Json) -> None:
        with self.store.transaction():
            self.store.put("schedules", id, item)
        self.controller.changed()

    def _saved(self, id: str) -> Json:
        item = self.store.get("schedules", id)
        if not item:
            raise NotFound("התזמון לא נמצא")
        return item

    def create(self, model: Schedule) -> Json:
        id = str(uuid4())
        item = self.prepare(model, id)
        if model.kind == "once" and not scheduler.next_run({**item, "enabled": True, "paused_until": None}, time()):
            raise Invalid("בחרו מועד עתידי")
        self._save(id, item)
        return self.describe(id, item)

    def update(self, id: str, model: Schedule) -> Json:
        self._saved(id)
        item = self.prepare(model, id)
        self._save(id, item)
        return self.describe(id, item)

    def toggle_skip(self, id: str) -> None:
        item = self._saved(id)
        run = scheduler.next_run(item, max(item["cursor"], time()))
        if not run:
            raise Conflict("אין ביצוע עתידי לדילוג")
        self._save(id, {**item, "skip": None if item.get("skip") == run[0] else run[0]})

    def delete(self, id: str) -> None:
        self._saved(id)
        with self.store.transaction():
            self.store.remove("schedules", id)
        self.controller.changed()

    def set_all_enabled(self, enabled: bool) -> None:
        replacement = {
            id: {**{k: v for k, v in item.items() if k not in PRIVATE}, "enabled": enabled}
            for id, item in self.store.all("schedules").items()
        }
        with self.store.transaction():
            for id, item in replacement.items():
                self.store.put("schedules", id, self.prepare(Schedule(**item), id, replacement))
        self.controller.changed()

"""Saved lighting profiles and schedules, including their backup format."""

from time import time
from uuid import uuid4

from pydantic import Field

from control import TITLES, Model, Profile, Schedule, actions_conflict, present, schedule_record
from local_home.errors import Conflict, Invalid, NotFound
from local_home.household_schedules import schedule_source
from local_home.scheduler import next_run, overlapping


class Backup(Model):
    version: int
    name: TITLES
    profiles: dict[str, Profile] = Field(max_length=120)
    schedules: dict[str, Schedule] = Field(max_length=150)


class Library:
    def __init__(self, store, controller, require_device):
        self.store = store
        self.controller = controller
        self.require_device = require_device

    def named(self, table, identity):
        item = self.store().get(table, identity)
        if item is None:
            raise NotFound("הפריט לא נמצא")
        return item

    def _replace(self, table, identity, item):
        with self.store().transaction():
            self.store().put(table, identity, item)
        self.controller().changed()

    def _erase(self, table, identity):
        with self.store().transaction():
            self.store().remove(table, identity)
        self.controller().changed()

    def rename_device(self, name):
        self._replace("settings", "name", name)

    def name(self):
        return self.store().get("settings", "name") or "המנורה שלי"

    def profiles(self):
        items = [{"id": identity, **item} for identity, item in self.store().all("profiles").items()]
        items.sort(key=lambda item: not item["favorite"])
        return items

    def create_profile(self, body):
        if len(self.store().all("profiles")) >= 120:
            raise Conflict("הגעתם למכסת הפרופילים")
        identity = str(uuid4())
        item = {**body.model_dump(exclude_none=True), "updated": time()}
        self._replace("profiles", identity, item)
        return {"id": identity, **item}

    def update_profile(self, identity, body):
        self.named("profiles", identity)
        item = {**body.model_dump(exclude_none=True), "updated": time()}
        self._replace("profiles", identity, item)
        return {"id": identity, **item}

    def delete_profile(self, identity):
        self.named("profiles", identity)
        if any(item["form"].get("profile") == identity for item in self.store().all("schedules").values()):
            raise Conflict("יש להעביר או למחוק את התזמונים שמשתמשים בפרופיל")
        self._erase("profiles", identity)

    def schedule_view(self, identity, item):
        upcoming = next_run(item, max(time(), item["cursor"]))
        skipping = bool(upcoming and upcoming[0] == item.get("skip"))
        if skipping:
            upcoming = next_run(item, upcoming[0])
        # Schedules saved by earlier versions still hold the settings they do not change as nulls.
        form = {**item["form"], "action": present(item["form"].get("action"))}
        return {
            "id": identity,
            **form,
            "next": upcoming[0] if upcoming else None,
            "skipping": skipping,
            "source": schedule_source(self.store(), identity),
        }

    def schedules(self):
        items = [self.schedule_view(identity, item) for identity, item in self.store().all("schedules").items()]
        items.sort(key=lambda item: item["next"] or float("inf"))
        return items

    def _prepare(self, form, identity, others, profiles):
        if form.profile and form.profile not in profiles:
            raise Invalid("פרופיל התאורה אינו קיים")
        item = schedule_record(form, self.require_device()["id"])
        for key, existing in others.items():
            if key != identity and overlapping(item, existing, actions_conflict):
                raise Conflict(f"המועד מתנגש עם התזמון {existing['name']}")
        return item

    def create_schedule(self, body):
        current = self.store().all("schedules")
        if len(current) >= 150:
            raise Conflict("הגעתם למכסת התזמונים")
        identity = str(uuid4())
        item = self._prepare(body, identity, current, self.store().all("profiles"))
        self._replace("schedules", identity, item)
        return self.schedule_view(identity, item)

    def update_schedule(self, identity, body):
        self.named("schedules", identity)
        item = self._prepare(body, identity, self.store().all("schedules"), self.store().all("profiles"))
        self._replace("schedules", identity, item)
        return self.schedule_view(identity, item)

    def toggle_skip(self, identity):
        item = self.named("schedules", identity)
        upcoming = next_run(item, max(item["cursor"], time()))
        if not upcoming:
            raise Conflict("אין ביצוע קרוב לדילוג")
        item["skip"] = None if item.get("skip") == upcoming[0] else upcoming[0]
        item["revision"] = str(uuid4())
        self._replace("schedules", identity, item)
        return self.schedule_view(identity, item)

    def delete_schedule(self, identity):
        self.named("schedules", identity)
        self._erase("schedules", identity)

    def export_backup(self):
        return {
            "version": 1,
            "name": self.name(),
            "profiles": {
                id: {k: v for k, v in p.items() if k != "updated"} for id, p in self.store().all("profiles").items()
            },
            "schedules": {id: s["form"] for id, s in self.store().all("schedules").items()},
        }

    def restore_backup(self, body):
        if body.version != 1:
            raise Invalid("גרסת הגיבוי אינה נתמכת")
        profiles = {id: {**item.model_dump(exclude_none=True), "updated": time()} for id, item in body.profiles.items()}
        schedules: dict = {}
        for id, item in body.schedules.items():
            schedules[id] = self._prepare(item, id, schedules, profiles)
        store = self.store()
        with store.transaction():
            for table, items in (("profiles", profiles), ("schedules", schedules)):
                for id in store.all(table):
                    store.remove(table, id)
                for id, item in items.items():
                    store.put(table, id, item)
            store.put("settings", "name", body.name)
        self.controller().changed()

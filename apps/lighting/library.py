"""Saved lighting profiles and schedules, including their backup format."""

from collections.abc import Callable, Container, Mapping
from time import time
from uuid import uuid4

from pydantic import Field

from control import Controller
from local_home.contracts import Json
from local_home.errors import Conflict, Invalid, NotFound
from local_home.household_schedules import edit_version, schedule_source
from local_home.scheduler import next_run, overlapping
from models import Model, Profile, Schedule, Title, actions_conflict, present, schedule_record
from store import Store


class Backup(Model):
    version: int
    name: Title
    profiles: dict[str, Profile] = Field(max_length=120)
    schedules: dict[str, Schedule] = Field(max_length=150)


class Library:
    def __init__(
        self, store: Callable[[], Store], controller: Callable[[], Controller], require_device: Callable[[], Json]
    ) -> None:
        self.store = store
        self.controller = controller
        self.require_device = require_device

    def named(self, table: str, identity: str) -> Json:
        item = self.store().get(table, identity)
        if item is None:
            raise NotFound("הפריט לא נמצא")
        return item

    def _replace(self, table: str, identity: str, item: object) -> None:
        with self.store().transaction():
            self.store().put(table, identity, item)
        self.controller().changed()

    def _erase(self, table: str, identity: str) -> None:
        with self.store().transaction():
            self.store().remove(table, identity)
        self.controller().changed()

    def rename_device(self, name: str) -> None:
        self._replace("settings", "name", name)

    def name(self) -> str:
        return self.store().get("settings", "name") or "המנורה שלי"

    def profiles(self) -> list[Json]:
        items = [{"id": identity, **item} for identity, item in self.store().all("profiles").items()]
        items.sort(key=lambda item: not item["favorite"])
        return items

    def create_profile(self, body: Profile) -> Json:
        if len(self.store().all("profiles")) >= 120:
            raise Conflict("הגעתם למכסת הפרופילים")
        identity = str(uuid4())
        item = {**body.model_dump(exclude_none=True), "updated": time()}
        self._replace("profiles", identity, item)
        return {"id": identity, **item}

    def update_profile(self, identity: str, body: Profile) -> Json:
        self.named("profiles", identity)
        item = {**body.model_dump(exclude_none=True), "updated": time()}
        self._replace("profiles", identity, item)
        return {"id": identity, **item}

    def delete_profile(self, identity: str) -> None:
        self.named("profiles", identity)
        if any(item["form"].get("profile") == identity for item in self.store().all("schedules").values()):
            raise Conflict("יש להעביר או למחוק את התזמונים שמשתמשים בפרופיל")
        self._erase("profiles", identity)

    def schedule_view(self, identity: str, item: Json) -> Json:
        upcoming = next_run(item, max(time(), item["cursor"]))
        skipping = bool(upcoming and upcoming[0] == item.get("skip"))
        if upcoming and skipping:
            upcoming = next_run(item, upcoming[0])
        # Schedules saved by earlier versions still hold the settings they do not change as nulls.
        form = {**item["form"], "action": present(item["form"].get("action"))}
        return {
            "id": identity,
            **form,
            "next": upcoming[0] if upcoming else None,
            "editVersion": edit_version(item),
            "skipping": skipping,
            "source": schedule_source(self.store(), identity),
        }

    def schedules(self) -> list[Json]:
        items = [self.schedule_view(identity, item) for identity, item in self.store().all("schedules").items()]
        items.sort(key=lambda item: item["next"] or float("inf"))
        return items

    def _prepare(self, form: Schedule, identity: str, others: Mapping[str, Json], profiles: Container[str]) -> Json:
        if form.profile and form.profile not in profiles:
            raise Invalid("פרופיל התאורה אינו קיים")
        item = schedule_record(form, self.require_device()["id"])
        for key, existing in others.items():
            if key != identity and overlapping(item, existing, actions_conflict):
                raise Conflict(f"המועד מתנגש עם התזמון {existing['name']}")
        return item

    def create_schedule(self, body: Schedule) -> Json:
        current = self.store().all("schedules")
        if len(current) >= 150:
            raise Conflict("הגעתם למכסת התזמונים")
        identity = str(uuid4())
        item = self._prepare(body, identity, current, self.store().all("profiles"))
        self._replace("schedules", identity, item)
        return self.schedule_view(identity, item)

    def update_schedule(self, identity: str, body: Schedule) -> Json:
        self.named("schedules", identity)
        item = self._prepare(body, identity, self.store().all("schedules"), self.store().all("profiles"))
        self._replace("schedules", identity, item)
        return self.schedule_view(identity, item)

    def toggle_skip(self, identity: str) -> Json:
        item = self.named("schedules", identity)
        upcoming = next_run(item, max(item["cursor"], time()))
        if not upcoming:
            raise Conflict("אין ביצוע קרוב לדילוג")
        item["skip"] = None if item.get("skip") == upcoming[0] else upcoming[0]
        item["revision"] = str(uuid4())
        self._replace("schedules", identity, item)
        return self.schedule_view(identity, item)

    def delete_schedule(self, identity: str) -> None:
        self.named("schedules", identity)
        self._erase("schedules", identity)

    def export_backup(self) -> Json:
        return {
            "version": 1,
            "name": self.name(),
            "profiles": {
                id: {k: v for k, v in p.items() if k != "updated"} for id, p in self.store().all("profiles").items()
            },
            "schedules": {id: s["form"] for id, s in self.store().all("schedules").items()},
        }

    def restore_backup(self, body: Backup) -> None:
        if body.version != 1:
            raise Invalid("גרסת הגיבוי אינה נתמכת")
        profiles = {id: {**item.model_dump(exclude_none=True), "updated": time()} for id, item in body.profiles.items()}
        schedules: dict[str, Json] = {}
        for id, item in body.schedules.items():
            schedules[id] = self._prepare(item, id, schedules, profiles)
        store = self.store()
        with store.transaction():
            for table, items in (("profiles", profiles), ("schedules", schedules)):
                for id in store.all(table):
                    store.remove(table, id)
                for id, saved in items.items():
                    store.put(table, id, saved)
            store.put("settings", "name", body.name)
        self.controller().changed()

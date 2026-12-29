"""Scenes: saved sets of per-device commands, and their execution."""

import asyncio
import hashlib
import json
from collections.abc import Collection, Sequence
from uuid import uuid4

from local_home.command_state import command_outcome
from local_home.contracts import Action, Json
from local_home.errors import Conflict, NotFound

from .controller import Controller
from .models import Group, validate_action
from .store import Store


def group_revision(group: Json) -> str:
    """Identify the exact commands a group would send, so a client can refuse a changed one."""
    canonical = json.dumps(group["actions"], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()[:32]


class Groups:
    def __init__(self, store: Store, controller: Controller) -> None:
        self.store = store
        self.controller = controller

    def list(self) -> list[Json]:
        return [{"id": id, **item, "revision": group_revision(item)} for id, item in self.store.all("groups").items()]

    def _checked(self, model: Group) -> Json:
        for id, action in model.actions.items():
            if not self.controller.device(id):
                raise NotFound("המזגן לא נמצא")
            validate_action(action)
        return model.model_dump()

    def _saved(self, id: str) -> Json:
        group = self.store.get("groups", id)
        if not group:
            raise NotFound("התרחיש לא נמצא")
        return group

    def _save(self, id: str, body: Json) -> Json:
        with self.store.transaction():
            self.store.put("groups", id, body)
        self.controller.changed()
        return {"id": id}

    def create(self, model: Group) -> Json:
        return self._save(str(uuid4()), self._checked(model))

    def update(self, id: str, model: Group) -> Json:
        self._saved(id)
        return self._save(id, self._checked(model))

    def delete(self, id: str) -> None:
        self._saved(id)
        with self.store.transaction():
            self.store.remove("groups", id)
        self.controller.changed()

    async def execute(
        self, id: str, retry: Collection[str] | None = None, revision: str | None = None
    ) -> Sequence[Json]:
        saved = self._saved(id)
        if revision is not None and revision != group_revision(saved):
            raise Conflict("התרחיש השתנה מאז שהוצג. בדקו את הפעולות שלו והפעילו אותו מחדש.")
        selected = {device: action for device, action in saved["actions"].items() if retry is None or device in retry}
        # The devices are commanded concurrently. One invalid saved action must refuse
        # the whole scene before any of them is sent, not while the others are running.
        for action in selected.values():
            validate_action(action)

        async def run(device: str, action: Action) -> Json:
            if self.controller.device(device):
                return await self.controller.manual(device, action)
            return {"device": device, "status": "unsupported", "outcome": command_outcome("unsupported")}

        return await asyncio.gather(*(run(device, action) for device, action in selected.items()))

    async def apply(self, model: Group) -> Sequence[Json]:
        actions = self._checked(model)["actions"]
        return await asyncio.gather(*(self.controller.manual(device, action) for device, action in actions.items()))

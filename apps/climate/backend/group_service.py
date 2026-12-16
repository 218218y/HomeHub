"""Scenes: saved sets of per-device commands, and their execution."""

import asyncio
import hashlib
import json
from uuid import uuid4

from local_home.command_state import command_outcome

from .errors import Conflict, NotFound
from .models import validate_action


def group_revision(group):
    """Identify the exact commands a group would send, so a client can refuse a changed one."""
    canonical = json.dumps(group["actions"], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()[:32]


class Groups:
    def __init__(self, store, controller):
        self.store = store
        self.controller = controller

    def list(self):
        return [{"id": id, **item, "revision": group_revision(item)} for id, item in self.store.all("groups").items()]

    def _checked(self, model):
        for id, action in model.actions.items():
            if not self.controller.device(id):
                raise NotFound("המזגן לא נמצא")
            validate_action(action)
        return model.model_dump()

    def _saved(self, id):
        group = self.store.get("groups", id)
        if not group:
            raise NotFound("התרחיש לא נמצא")
        return group

    def _save(self, id, body):
        with self.store.transaction():
            self.store.put("groups", id, body)
        self.controller.changed()
        return {"id": id}

    def create(self, model):
        return self._save(str(uuid4()), self._checked(model))

    def update(self, id, model):
        self._saved(id)
        return self._save(id, self._checked(model))

    def delete(self, id):
        self._saved(id)
        with self.store.transaction():
            self.store.remove("groups", id)
        self.controller.changed()

    async def execute(self, id, retry=None, revision=None):
        saved = self._saved(id)
        if revision is not None and revision != group_revision(saved):
            raise Conflict("התרחיש השתנה מאז שהוצג. בדקו את הפעולות שלו והפעילו אותו מחדש.")
        selected = {device: action for device, action in saved["actions"].items()
                    if retry is None or device in retry}
        # The devices are commanded concurrently. One invalid saved action must refuse
        # the whole scene before any of them is sent, not while the others are running.
        for action in selected.values():
            validate_action(action)

        async def run(device, action):
            if self.controller.device(device):
                return await self.controller.manual(device, action)
            return {"device": device, "status": "unsupported", "outcome": command_outcome("unsupported")}

        return await asyncio.gather(*(run(device, action) for device, action in selected.items()))

    async def apply(self, model):
        actions = self._checked(model)["actions"]
        return await asyncio.gather(*(self.controller.manual(device, action) for device, action in actions.items()))

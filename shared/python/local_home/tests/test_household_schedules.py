import json
import tempfile
import unittest
from contextlib import nullcontext
from copy import deepcopy
from pathlib import Path
from time import time
from uuid import uuid4

from local_home.household_schedules import HouseholdSchedules
from local_home.json_files import write_json


class Store:
    def __init__(self):
        self.tables = {"settings": {}, "schedules": {}}

    def transaction(self):
        return nullcontext()

    def get(self, table, key):
        return deepcopy(self.tables[table].get(key))

    def all(self, table):
        return deepcopy(self.tables[table])

    def put(self, table, key, value):
        self.tables[table][key] = deepcopy(value)

    def remove(self, table, key):
        self.tables[table].pop(key, None)


class Controller:
    def changed(self):
        pass

    def device(self, identity):
        return {"id": identity, "online": True}


class HouseholdScheduleTest(unittest.IsolatedAsyncioTestCase):
    async def test_edit_projection_tombstone_conflict_and_scope(self):
        with tempfile.TemporaryDirectory() as temp:
            first, second = Path(temp) / "first", Path(temp) / "second"
            first.mkdir()
            second.mkdir()
            stores = [Store(), Store()]
            replicas = [
                HouseholdSchedules(
                    path, store, Controller(), "climate", lambda form, devices: {**form, "devices": devices}
                )
                for path, store in zip((first, second), stores, strict=True)
            ]
            a, b = replicas
            identity = str(uuid4())
            value = {
                "name": "Example",
                "devices": ["aabbccddeeff"],
                "cadence": "weekly",
                "days": [0],
                "time": "12:30",
                "end": None,
                "at": None,
                "action": {"power": 0},
                "profile": None,
                "enabled": False,
                "pausedUntil": None,
                "skipUtc": None,
            }

            def project(replica, revision, items, processed=None, scope="home"):
                write_json(
                    replica.cloud,
                    {
                        "scope": scope,
                        "revision": revision,
                        "items": items,
                        "processed": processed or {},
                        "readAt": time() * 1000,
                    },
                )

            project(a, 0, {})
            project(b, 0, {})
            a.reconcile()
            stores[0].put("schedules", identity, a.record(value))
            a.reconcile()
            edit = json.loads(a.edits.read_text())[identity]
            self.assertEqual(edit["value"], value)
            self.assertEqual(edit["baseRevision"], 0)
            items = {identity: {"revision": 1, "value": value}}
            project(a, 1, items, {identity: {"editId": edit["editId"], "conflict": False}})
            project(b, 1, items)
            a.reconcile()
            b.reconcile()
            self.assertEqual(b.definition(stores[1].get("schedules", identity)), value)
            self.assertEqual(json.loads(a.edits.read_text()), {})
            original_revision = stores[1].get("schedules", identity)["revision"]
            b.reconcile()
            self.assertEqual(stores[1].get("schedules", identity)["revision"], original_revision)
            stores[0].put("schedules", identity, a.record({**value, "name": "Local edit"}))
            a.reconcile()
            pending = json.loads(a.edits.read_text())[identity]
            self.assertEqual(pending["baseRevision"], 1)
            edited = {**value, "name": "Cloud edit"}
            project(
                a,
                2,
                {identity: {"revision": 2, "value": edited}},
                {identity: {"editId": pending["editId"], "conflict": True}},
            )
            a.reconcile()
            self.assertEqual(a.definition(stores[0].get("schedules", identity)), edited)
            self.assertEqual(
                stores[0].get("settings", "household_schedule_sync")["conflicts"][identity]["name"], "Local edit"
            )
            project(b, 3, {identity: {"revision": 3, "value": None}})
            b.reconcile()
            self.assertIsNone(stores[1].get("schedules", identity))
            project(a, 0, {}, scope="another-home")
            a.reconcile()
            self.assertEqual(a.definition(stores[0].get("schedules", identity)), edited)

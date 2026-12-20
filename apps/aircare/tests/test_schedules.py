import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from devices import DeviceError
from schedules import ScheduleEdit, ScheduleLibrary


class Devices:
    def entry(self, identity):
        return {"id": identity, "model": "zhimi.airp.mb5"}


class SharedSchedulesTest(unittest.TestCase):
    def test_pending_edit_conflict_and_confirmed_tombstone(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            library = ScheduleLibrary(directory, Devices())
            identity = str(uuid4())
            value = {"device": "12345678", "model": "zhimi.airp.mb5", "name": "בוקר",
                     "minute": 480, "days": 127, "power": True, "enabled": True}
            def edit(revision, entry, edit_id=None):
                return ScheduleEdit(id=identity, value=entry, revision=revision, editId=edit_id)
            def project(items, processed):
                library.cloud.write_text(json.dumps({"scope": "home", "items": items, "processed": processed}))
            with self.assertRaises(DeviceError):
                library.change(edit(0, value))
            project({}, {})
            pending = library.change(edit(0, value))["schedules"][0]
            self.assertTrue(pending["pending"])
            with self.assertRaises(DeviceError):
                library.change(edit(0, value))
            current = {**value, "name": "ערב"}
            project({identity: {"value": current, "revision": 1}},
                    {identity: {"editId": pending["editId"], "conflict": True}})
            conflict = library.overview()["schedules"][0]
            self.assertTrue(conflict["conflict"])
            self.assertEqual(conflict["value"], current)
            removed = library.change(edit(1, None))["schedules"][0]
            project({identity: {"value": None, "revision": 2}},
                    {identity: {"editId": removed["editId"], "conflict": False}})
            self.assertEqual(library.overview()["schedules"], [])

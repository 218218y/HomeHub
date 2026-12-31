import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from registry import DeviceError
from schedules import ScheduleEdit, ScheduleLibrary


class Registry:
    def entry(self, identity):
        return {"id": identity, "model": "zhimi.airp.mb5"}


class SharedSchedulesTest(unittest.TestCase):
    def test_single_date_requires_matching_day_and_capability(self):
        with tempfile.TemporaryDirectory() as temp:
            library = ScheduleLibrary(Path(temp), Registry())
            value = dict(
                device="12345678",
                model="zhimi.airp.mb5",
                name="once",
                minute=480,
                days=1,
                power=True,
                enabled=True,
                date="2031-01-05",
            )
            request = dict(id=str(uuid4()), revision=0, value=value, editId=None)
            change = ScheduleEdit.model_validate(request)
            with self.assertRaises(DeviceError):
                library.change(change)
            library.cloud.write_text(json.dumps({"scope": "home", "dated": True, "items": {}, "processed": {}}))
            self.assertEqual(library.change(change)["schedules"][0]["value"]["date"], value["date"])
            value["days"] = 2
            with self.assertRaises(ValueError):
                ScheduleEdit.model_validate(request)

    def test_pending_edit_conflict_and_confirmed_tombstone(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            library = ScheduleLibrary(directory, Registry())
            identity = str(uuid4())
            value = {
                "device": "12345678",
                "model": "zhimi.airp.mb5",
                "name": "בוקר",
                "minute": 480,
                "days": 127,
                "power": True,
                "enabled": True,
            }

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
            project(
                {identity: {"value": current, "revision": 1}},
                {identity: {"editId": pending["editId"], "conflict": True}},
            )
            conflict = library.overview()["schedules"][0]
            self.assertTrue(conflict["conflict"])
            self.assertEqual(conflict["value"], current)
            removed = library.change(edit(1, None))["schedules"][0]
            project(
                {identity: {"value": None, "revision": 2}}, {identity: {"editId": removed["editId"], "conflict": False}}
            )
            self.assertEqual(library.overview()["schedules"], [])

    def test_extended_edit_requires_compatible_platform_and_is_fenced_from_legacy_workers(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            library = ScheduleLibrary(directory, Registry())
            value = {
                "device": "12345678",
                "model": "zhimi.airp.mb5",
                "name": "בוקר",
                "minute": 480,
                "days": 127,
                "power": True,
                "enabled": True,
                "settings": {"mode": 2, "field": "favoriteLevel", "value": 5},
            }
            identity = uuid4()
            edit = ScheduleEdit(id=identity, value=value, revision=0, editId=None)
            library.cloud.write_text(json.dumps({"scope": "home", "items": {}, "processed": {}}))
            with self.assertRaises(DeviceError):
                library.change(edit)
            library.cloud.write_text(json.dumps({"scope": "home", "items": {}, "processed": {}, "scheduleProtocol": 2}))
            row = library.change(edit)["schedules"][0]
            self.assertEqual(row["value"], value)
            self.assertEqual(
                json.loads(library.edits.read_text())[str(identity)]["editScope"], "home|aircare-settings-v2"
            )

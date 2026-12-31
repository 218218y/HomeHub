import unittest
from uuid import uuid4

from test_household_schedules import Store

from local_home.errors import Conflict
from local_home.household_schedules import change_schedule, edit_version


class ScheduleEditTests(unittest.TestCase):
    def test_retry_and_changed_payload(self):
        store = Store()
        key = uuid4()
        args = store, None, None, key
        result = change_schedule(*args, {"days": [5]}, lambda: {"id": "one"})
        self.assertEqual(change_schedule(*args, {"days": [5]}, self.fail), result)
        with self.assertRaises(Conflict):
            change_schedule(*args, {"days": [6]}, self.fail)

    def test_stale_editor_cannot_change_skipped_schedule(self):
        store = Store()
        store.put("schedules", "one", {"skip": 10})
        with self.assertRaises(Conflict):
            change_schedule(store, "one", edit_version({"skip": None}), None, {}, self.fail)
        with self.assertRaises(Conflict):
            change_schedule(store, "gone", edit_version({}), None, {}, self.fail)

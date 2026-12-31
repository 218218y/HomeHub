import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import shared_log
from runs import Change
from shared_log import BATCH, COVERED, EVERY, KEPT, SETTLED, SharedLog
from store import Store

PLUG = "a" * 24
NOW = 1_800_000_000.0
HOME = '["https://project.supabase.co","home"]'


class Computer:
    """One computer of the home: its store, and the files that Platform exchanges with the cloud."""

    def __init__(self, case, cloud, name, place="other", rank=1):
        folder = tempfile.TemporaryDirectory()
        case.addCleanup(folder.cleanup)
        self.cloud, self.name, self.place, self.rank = cloud, name, place, rank
        self.folder = Path(folder.name)
        self.store = Store(self.folder / "switcher.sqlite3")
        case.addCleanup(self.store.db.close)
        self.store.remember(PLUG, "דוד", "Power Plug")
        self.start()

    def start(self, at=NOW - COVERED):
        with patch.object(shared_log.time, "time", return_value=at):
            self.log = SharedLog(self.folder, self.store)

    def hears(self, action, at, cause="person", seconds=None):
        with patch("store.time.time", return_value=at):
            self.store.observed(PLUG, Change(action, at, cause, seconds))

    def commands(self, action, at, result="verified"):
        with patch("store.time.time", return_value=at):
            self.store.finish(self.store.begin(PLUG, action), result)

    def offers(self, at):
        with (
            patch.object(shared_log.time, "time", return_value=at),
            patch.object(shared_log.time, "monotonic", return_value=at),
        ):
            self.log.offer()
        return self.outbox()

    def outbox(self):
        path = self.folder / "switcher-log-outbox.json"
        return json.loads(path.read_text("utf-8"))["events"] if path.exists() else []

    def syncs(self, scope=HOME):
        """What Platform does in one pass."""
        for event in self.outbox():
            self.cloud.setdefault(event["id"], {**event, "teller": self})
        rows = [
            {
                **{key: value for key, value in row.items() if key != "teller"},
                "computer": row["teller"].name,
                "place": "this" if row["teller"] is self else row["teller"].place,
            }
            for row in sorted(self.cloud.values(), key=lambda row: -row["at"])[:KEPT]
        ]
        path = self.folder / "switcher-log-cloud.json"
        path.write_text(json.dumps({"scope": scope, "rank": self.rank, "rows": rows}), "utf-8")
        self.changes = getattr(self, "changes", 0) + 1
        os.utime(path, (self.changes, self.changes))

    def shows(self):
        return [
            (event["action"], event["cause"] if event["result"] == "observed" else "homehub", event["place"])
            for event in reversed(self.log.history()["events"])
        ]


class SharedLogTests(unittest.TestCase):
    def setUp(self):
        self.cloud = {}
        self.home = Computer(self, self.cloud, "home-computer", "home", 0)
        self.office = Computer(self, self.cloud, "office")

    def join(self):
        """Both computers ask, and the first one asks again for what the second one told."""
        for computer in (self.home, self.office, self.home):
            computer.syncs()

    def test_computer_that_was_closed_receives_what_the_home_computer_heard(self):
        self.home.hears("on", NOW, "schedule")
        self.home.hears("off", NOW + 1800, "auto_shutdown", 1800)
        self.assertEqual(self.home.offers(NOW + 1900), [], "nothing is offered before the first answer of the cloud")
        self.assertFalse(self.home.log.history()["shared"])
        self.join()
        self.assertEqual(len(self.home.offers(NOW + 1900)), 2)
        self.join()
        self.assertEqual(self.office.shows(), [("on", "schedule", "home"), ("off", "auto_shutdown", "home")])
        self.assertEqual(self.office.log.history()["events"][0]["seconds"], 1800)
        self.assertTrue(self.office.log.history()["shared"])
        self.assertEqual(self.home.shows(), [("on", "schedule", "this"), ("off", "auto_shutdown", "this")])

    def test_change_that_all_heard_is_told_once_and_a_command_explains_it(self):
        self.join()
        self.home.hears("on", NOW + 2)
        self.office.commands("on", NOW)
        self.home.hears("off", NOW + 600, "person", 598)
        self.office.hears("off", NOW + 601, None)
        later = NOW + 700
        self.home.offers(later)
        self.home.syncs()
        self.office.syncs()
        self.assertEqual([event["result"] for event in self.office.offers(later + COVERED)], ["verified"])
        self.join()
        self.assertEqual(self.home.shows(), [("on", "homehub", "other"), ("off", "person", "this")])
        self.assertEqual(self.office.shows(), [("on", "homehub", "this"), ("off", "person", "home")])
        self.assertEqual(len(self.cloud), 3)

    def test_other_computers_wait_for_the_home_computer_and_tell_what_it_missed(self):
        self.join()
        self.office.hears("on", NOW, "timer")
        self.assertEqual(self.office.offers(NOW + SETTLED), [])
        self.assertEqual(len(self.office.offers(NOW + COVERED)), 1)
        self.join()
        self.home.hears("off", NOW + 9000, "unseen")
        self.assertEqual(self.home.shows(), [("on", "timer", "other"), ("off", "unseen", "this")])

    def test_late_notice_adds_nothing_when_the_others_heard_the_change_itself(self):
        self.home.hears("on", NOW)
        self.home.hears("off", NOW + 60, "person", 60)
        self.office.hears("on", NOW + 1)
        self.office.hears("off", NOW + 30000, "unseen")
        self.join()
        self.home.offers(NOW + 200)
        self.join()
        self.assertEqual(self.office.shows(), [("on", "person", "this"), ("off", "person", "home")])
        self.assertEqual(self.office.offers(NOW + 40000), [])

    def test_quick_changes_stay_apart(self):
        for computer, late in ((self.home, 0), (self.office, 1)):
            for action, at in (("on", 0), ("off", 8), ("on", 16), ("off", 24)):
                computer.hears(action, NOW + at + late)
        self.join()
        self.home.offers(NOW + 200)
        self.join()
        self.assertEqual([action for action, *_ in self.office.shows()], ["on", "off", "on", "off"])

    def test_two_commands_and_a_failed_one_are_all_kept(self):
        self.home.commands("on", NOW)
        self.office.commands("on", NOW + 3)
        self.office.commands("off", NOW + 5, "failed")
        self.home.hears("off", NOW + 6)
        self.join()
        self.office.offers(NOW + 200)
        self.join()
        self.assertEqual(
            self.home.shows(),
            [
                ("on", "homehub", "this"),
                ("on", "homehub", "other"),
                ("off", "homehub", "other"),
                ("off", "person", "this"),
            ],
        )

    def test_batches_are_rare_and_a_waiting_batch_is_not_written_again(self):
        self.join()
        outbox = self.home.folder / "switcher-log-outbox.json"
        self.home.hears("on", NOW)
        self.assertEqual(self.home.offers(NOW + SETTLED - 1), [], "its reason may still be found")
        self.assertEqual(len(self.home.offers(NOW + SETTLED)), 1)
        written = outbox.stat().st_mtime_ns
        self.home.hears("off", NOW + 100)
        self.assertEqual(len(self.home.offers(NOW + SETTLED + EVERY - 1)), 1)
        self.assertEqual(outbox.stat().st_mtime_ns, written)
        self.assertEqual(len(self.home.offers(NOW + SETTLED + EVERY)), 2)
        written = outbox.stat().st_mtime_ns
        self.home.syncs()
        self.home.offers(NOW + 9 * EVERY)
        self.assertEqual(outbox.stat().st_mtime_ns, written)

    def test_long_log_goes_in_parts_and_old_lines_are_not_offered_to_a_full_cloud(self):
        self.join()
        for index in range(BATCH + 50):
            self.home.hears("on" if index % 2 == 0 else "off", NOW + index * 100)
        end = NOW + (BATCH + 50) * 100
        self.assertEqual(len(self.home.offers(end)), BATCH)
        self.assertEqual(len(self.home.offers(end + EVERY)), BATCH, "the cloud has not answered yet")
        self.home.syncs()
        self.assertEqual(len(self.home.offers(end + EVERY + 30)), 50)
        self.home.syncs()
        self.assertEqual(len(self.cloud), BATCH + 50)
        for index in range(KEPT):
            line = {**next(iter(self.cloud.values())), "id": f"later-{index}", "at": round((end + index * 100) * 1000)}
            self.cloud[line["id"]] = line
        self.office.hears("on", NOW - 5000)
        self.office.syncs()
        self.assertEqual(self.office.offers(end + KEPT * 100 + COVERED), [])

    def test_log_of_a_former_home_is_not_told_to_a_new_one(self):
        self.home.hears("on", NOW)
        self.home.syncs()
        self.assertEqual(len(self.home.offers(NOW + 100)), 1)
        self.cloud.clear()
        (self.home.folder / "switcher-log-outbox.json").unlink()
        self.home.syncs("another home")
        self.home.start()
        self.assertEqual(self.home.offers(NOW + 2000), [])
        self.home.hears("off", NOW + 3000)
        self.assertEqual([event["action"] for event in self.home.offers(NOW + 4000)], ["off"])

    def test_unreadable_file_leaves_the_log_of_this_computer(self):
        self.home.hears("on", NOW)
        (self.home.folder / "switcher-log-cloud.json").write_text("{", "utf-8")
        with self.assertLogs("shared_log", "WARNING"):
            self.assertEqual(self.home.shows(), [("on", "person", "this")])
        self.assertEqual(self.home.offers(NOW + 100), [])

    def test_own_line_that_this_store_lost_returns_from_the_cloud(self):
        self.home.hears("on", NOW)
        self.home.syncs()
        self.home.offers(NOW + 100)
        self.home.syncs()
        self.home.store.db.execute("DELETE FROM events")
        self.home.store.db.commit()
        self.assertEqual(self.home.shows(), [("on", "person", "this")])


if __name__ == "__main__":
    unittest.main()

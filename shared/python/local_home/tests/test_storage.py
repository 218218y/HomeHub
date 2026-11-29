import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from local_home.command_state import recovered_receipts, recovery_status
from local_home.storage import SQLiteStore


class StorageTests(unittest.TestCase):
    def test_failed_migration_rolls_back_schema_and_version_then_allows_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "data.sqlite3")
            schema = ("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY)",)
            with closing(SQLiteStore(path, schema).db) as db:
                with db:
                    db.execute("INSERT INTO events VALUES (17)")
            with self.assertRaises(sqlite3.Error):
                SQLiteStore(path, schema, migrations=(("ALTER TABLE events ADD COLUMN outcome TEXT",
                                                       "INVALID STATEMENT"),))
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (0,))
                self.assertEqual(db.execute("SELECT * FROM events").fetchall(), [(17,)])
            with closing(SQLiteStore(path, schema, migrations=(("ALTER TABLE events ADD COLUMN outcome TEXT",),)).db) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (1,))
                self.assertEqual(db.execute("SELECT * FROM events").fetchall(), [(17, None)])

    def test_recovery_marks_only_interrupted_receipts_uncertain(self):
        records = [("a", {"status": "sending", "requested": "off"}), ("b", {"status": "verified"})]
        self.assertEqual(list(recovered_receipts(records, sending="sending", uncertain="unknown")),
                         [("a", {"status": "unknown", "requested": "off"})])
        self.assertEqual(recovery_status("pending", "unverified"), "unverified")
        with self.assertRaises(ValueError):
            recovery_status("pending", "verified")

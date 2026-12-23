import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from local_home.command_state import recovered_receipts, recovery_status
from local_home.storage import SQLiteStore


class StorageTests(unittest.TestCase):
    def test_outer_rollback_undoes_successful_nested_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            store = SQLiteStore(Path(directory, "data.sqlite3"), ("CREATE TABLE events (id INTEGER)",))
            with closing(store.db) as db:
                with self.assertRaisesRegex(ValueError, "outer failure"):
                    with store.transaction():
                        db.execute("INSERT INTO events VALUES (1)")
                        with store.transaction():
                            db.execute("INSERT INTO events VALUES (2)")
                        raise ValueError("outer failure")
                self.assertEqual(db.execute("SELECT * FROM events").fetchall(), [])

    def test_nested_rollback_preserves_outer_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            store = SQLiteStore(Path(directory, "data.sqlite3"), ("CREATE TABLE events (id INTEGER)",))
            with closing(store.db) as db:
                with store.transaction():
                    db.execute("INSERT INTO events VALUES (1)")
                    with self.assertRaises(ValueError):
                        with store.transaction():
                            db.execute("INSERT INTO events VALUES (2)")
                            raise ValueError("inner failure")
                    db.execute("INSERT INTO events VALUES (3)")
                self.assertEqual(db.execute("SELECT * FROM events ORDER BY id").fetchall(), [(1,), (3,)])

    def test_future_version_is_rejected_before_schema_or_journal_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "data.sqlite3")
            with closing(sqlite3.connect(path)) as db:
                db.execute("PRAGMA user_version=1")
            with self.assertRaisesRegex(sqlite3.DatabaseError, "newer"):
                SQLiteStore(path, ("INVALID STATEMENT",), wal=True)
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (1,))
                self.assertEqual(db.execute("PRAGMA journal_mode").fetchone(), ("delete",))

    def test_failed_migration_rolls_back_schema_and_version_then_allows_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "data.sqlite3")
            schema = ("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY)",)
            with closing(SQLiteStore(path, schema).db) as db:
                with db:
                    db.execute("INSERT INTO events VALUES (17)")
            with self.assertRaises(sqlite3.Error):
                SQLiteStore(
                    path, schema, migrations=(("ALTER TABLE events ADD COLUMN outcome TEXT", "INVALID STATEMENT"),)
                )
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (0,))
                self.assertEqual(db.execute("SELECT * FROM events").fetchall(), [(17,)])
            with closing(
                SQLiteStore(path, schema, migrations=(("ALTER TABLE events ADD COLUMN outcome TEXT",),)).db
            ) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (1,))
                self.assertEqual(db.execute("SELECT * FROM events").fetchall(), [(17, None)])

    def test_recovery_marks_only_interrupted_receipts_uncertain(self):
        records = [("a", {"status": "sending", "requested": "off"}), ("b", {"status": "verified"})]
        self.assertEqual(
            list(recovered_receipts(records, sending="sending", uncertain="unknown")),
            [("a", {"status": "unknown", "requested": "off"})],
        )
        self.assertEqual(recovery_status("pending", "unverified"), "unverified")
        with self.assertRaises(ValueError):
            recovery_status("pending", "verified")

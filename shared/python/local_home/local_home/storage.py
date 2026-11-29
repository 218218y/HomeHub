import sqlite3
from contextlib import contextmanager
from pathlib import Path


class SQLiteStore:
    database_errors = (sqlite3.Error,)

    def __init__(self, path, schema, *, timeout=5.0, wal=False, rows=False, migrations=()):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, timeout=timeout)
        try:
            if rows:
                self.db.row_factory = sqlite3.Row
            if wal:
                self.db.execute("PRAGMA journal_mode=WAL").fetchone()
            with self.transaction():
                # DDL and user_version must commit together, including on a fresh database.
                self.db.execute("BEGIN IMMEDIATE")
                for statement in schema:
                    self.db.execute(statement)
                version = self.db.execute("PRAGMA user_version").fetchone()[0]
                if migrations and version > len(migrations):
                    raise sqlite3.DatabaseError("Database schema is newer than this application")
                for next_version, statements in enumerate(migrations, 1):
                    if next_version > version:
                        for statement in statements:
                            self.db.execute(statement)
                        self.db.execute(f"PRAGMA user_version={next_version}")
        except BaseException:
            self.db.close()
            raise

    @contextmanager
    def transaction(self):
        with self.db:
            yield

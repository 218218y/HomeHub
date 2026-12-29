import sqlite3
from collections.abc import Iterable, Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4


class SQLiteStore:
    database_errors = (sqlite3.Error,)

    def __init__(
        self,
        path: Path,
        schema: Iterable[str],
        *,
        timeout: float = 5.0,
        wal: bool = False,
        rows: bool = False,
        migrations: Sequence[Iterable[str]] = (),
    ) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, timeout=timeout)
        try:
            if rows:
                self.db.row_factory = sqlite3.Row
            supported_version = len(migrations)
            with self.db:
                # DDL and user_version must commit together, including on a fresh database.
                self.db.execute("BEGIN IMMEDIATE")
                version = self.db.execute("PRAGMA user_version").fetchone()[0]
                if version > supported_version:
                    raise sqlite3.DatabaseError("Database schema is newer than this application")
                for statement in schema:
                    self.db.execute(statement)
                for next_version, statements in enumerate(migrations, 1):
                    if next_version > version:
                        for statement in statements:
                            self.db.execute(statement)
                        self.db.execute(f"PRAGMA user_version={next_version}")
            if wal:
                self.db.execute("PRAGMA journal_mode=WAL").fetchone()
        except BaseException:
            self.db.close()
            raise

    @contextmanager
    def transaction(self) -> Iterator[None]:
        if not self.db.in_transaction:
            with self.db:
                self.db.execute("BEGIN")
                yield
            return

        savepoint = f"local_home_{uuid4().hex}"
        self.db.execute(f"SAVEPOINT {savepoint}")
        try:
            yield
        except BaseException:
            if self.db.in_transaction:
                self.db.execute(f"ROLLBACK TO SAVEPOINT {savepoint}")
                self.db.execute(f"RELEASE SAVEPOINT {savepoint}")
            raise
        else:
            self.db.execute(f"RELEASE SAVEPOINT {savepoint}")

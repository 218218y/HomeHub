import os
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import mkstemp


def backup_database(source: Path, destination: Path) -> None:
    if source.resolve() == destination.resolve() or destination.exists():
        raise ValueError("Choose a new destination for the backup")
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, name = mkstemp(dir=destination.parent, suffix=".sqlite3.tmp")
    os.close(fd)
    temporary = Path(name)
    try:
        with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as existing:
            with closing(sqlite3.connect(temporary)) as candidate:
                existing.backup(candidate)
                if candidate.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise ValueError("SQLite backup failed its integrity check")
        # os.link creates the final name atomically without replacing another backup.
        os.link(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)

import time
from collections.abc import Iterable
from pathlib import Path

from local_home.command_state import recovery_status
from local_home.contracts import Json
from local_home.storage import SQLiteStore
from models import BackupDevice
from runs import Change


class Store(SQLiteStore):
    def __init__(self, path: Path) -> None:
        self._pruned_at = 0
        super().__init__(
            path,
            (
                """
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT NOT NULL,
                alias TEXT NOT NULL DEFAULT '', room TEXT NOT NULL DEFAULT '',
                favorite INTEGER NOT NULL DEFAULT 0
            )""",
                """
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, action TEXT NOT NULL,
                result TEXT NOT NULL, at REAL NOT NULL
            )""",
                """
            CREATE TABLE IF NOT EXISTS energy_minutes (
                device_id TEXT NOT NULL, minute INTEGER NOT NULL,
                watt_seconds REAL NOT NULL, seconds REAL NOT NULL, peak INTEGER NOT NULL,
                PRIMARY KEY (device_id, minute)
            ) WITHOUT ROWID""",
                "CREATE INDEX IF NOT EXISTS energy_retention ON energy_minutes(minute)",
            ),
            timeout=0.15,
            rows=True,
            migrations=(
                (
                    "ALTER TABLE events ADD COLUMN finished REAL",
                    "ALTER TABLE events ADD COLUMN acknowledged INTEGER NOT NULL DEFAULT 0",
                    "UPDATE events SET acknowledged=1",
                ),
                (
                    "ALTER TABLE events ADD COLUMN cause TEXT",
                    "ALTER TABLE events ADD COLUMN seconds INTEGER",
                ),
                (
                    """CREATE TABLE log_home (
                        only INTEGER PRIMARY KEY CHECK (only = 1), scope TEXT NOT NULL, since REAL NOT NULL
                    )""",
                ),
            ),
        )
        with self.transaction():
            self.db.execute(
                "UPDATE events SET result=?, finished=? WHERE result=?",
                (recovery_status("pending", "unverified"), time.time(), "pending"),
            )

    def add_energy(self, uid: str, rows: list[tuple[int, float, float, int]]) -> None:
        with self.transaction():
            self.db.executemany(
                """
                INSERT INTO energy_minutes (device_id, minute, watt_seconds, seconds, peak) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(device_id, minute) DO UPDATE SET
                    watt_seconds=watt_seconds+excluded.watt_seconds, seconds=seconds+excluded.seconds,
                    peak=max(peak,excluded.peak) WHERE seconds+excluded.seconds <= 60.0001""",
                [(uid, *row) for row in rows],
            )
            if rows[-1][0] - self._pruned_at >= 3600:
                self.db.execute("DELETE FROM energy_minutes WHERE minute<?", (rows[-1][0] - 367 * 86400,))
                self._pruned_at = rows[-1][0]

    def remember(self, uid: str, name: str, model: str) -> None:
        with self.transaction():
            self.db.execute(
                """
                INSERT INTO devices (id, name, model) VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name=excluded.name, model=excluded.model
            """,
                (uid, name, model),
            )

    def preferences(self, uid: str, changes: Json) -> bool:
        columns = [key for key in ("alias", "room", "favorite") if key in changes]
        if not columns:
            return False
        fields = ", ".join(f"{column}=?" for column in columns)
        with self.transaction():
            return (
                self.db.execute(
                    f"UPDATE devices SET {fields} WHERE id=?",
                    (*(changes[key] for key in columns), uid),
                ).rowcount
                == 1
            )

    def has_energy(self, uid: str) -> bool:
        return self.db.execute("SELECT 1 FROM energy_minutes WHERE device_id=? LIMIT 1", (uid,)).fetchone() is not None

    def devices(self) -> list[Json]:
        return [dict(row) for row in self.db.execute("SELECT * FROM devices ORDER BY favorite DESC, room, name, id")]

    def observed(self, uid: str, change: Change) -> int:
        """Keep a change that the device reported and that was not asked for here."""
        with self.transaction():
            ((event,),) = self.db.execute(
                """INSERT INTO events(device_id,action,result,at,finished,cause,seconds)
                VALUES(?,?,'observed',?,?,?,?) RETURNING id""",
                (uid, change.action, change.at, time.time(), change.cause, change.seconds),
            ).fetchall()
            self.db.execute(
                "DELETE FROM events WHERE result='observed' AND id NOT IN (SELECT id FROM events WHERE result='observed' ORDER BY id DESC LIMIT 500)"
            )
            return int(event)

    def log_since(self, scope: str, now: float) -> float:
        """From when the log belongs to this home. What a former home did is never told to a new one."""
        row = self.db.execute("SELECT scope, since FROM log_home").fetchone()
        if row and row["scope"] == scope:
            return float(row["since"])
        since = now if row else 0.0
        with self.transaction():
            self.db.execute("INSERT OR REPLACE INTO log_home VALUES (1, ?, ?)", (scope, since))
        return since

    def explain(self, event: int, cause: str) -> None:
        with self.transaction():
            self.db.execute("UPDATE events SET cause=? WHERE id=?", (cause, event))

    def last_switch(self, uid: str) -> Json | None:
        row = self.db.execute(
            """SELECT action, result, at FROM events WHERE device_id=? AND action IN ('on','off','timer')
            AND result NOT IN ('failed','pending') ORDER BY at DESC, id DESC LIMIT 1""",
            (uid,),
        ).fetchone()
        return dict(row) if row else None

    def turned_on_around(self, uid: str, at: float) -> bool:
        return (
            self.db.execute(
                """SELECT 1 FROM events WHERE device_id=? AND action IN ('on','timer') AND result!='failed'
                AND at BETWEEN ? AND ? LIMIT 1""",
                (uid, at - 30, at + 30),
            ).fetchone()
            is not None
        )

    def begin(self, uid: str, action: str) -> int:
        with self.transaction():
            ((event,),) = self.db.execute(
                "INSERT INTO events(device_id, action, result, at) VALUES (?, ?, ?, ?) RETURNING id",
                (uid, action, "pending", time.time()),
            ).fetchall()
            return int(event)

    def finish(self, event: int, result: str) -> None:
        with self.transaction():
            self.db.execute("UPDATE events SET result=?, finished=? WHERE id=?", (result, time.time(), event))
            if result in {"failed", "unverified"}:
                self.db.execute(
                    """
                    UPDATE events SET acknowledged=1 WHERE id < ?
                    AND (result='unverified' OR (result='failed' AND action='off'))
                    AND (device_id, action) = (SELECT device_id, action FROM events WHERE id=?)
                """,
                    (event, event),
                )
            self.db.execute(
                """
                DELETE FROM events WHERE id <= ? AND result != 'pending'
                AND (acknowledged=1 OR (result != 'unverified' AND NOT (result='failed' AND action='off')))
            """,
                (event - 500,),
            )

    def acknowledge(self, event: int) -> bool:
        with self.transaction():
            return (
                self.db.execute(
                    """UPDATE events SET acknowledged=1 WHERE id=?
                   AND (result='unverified' OR (result='failed' AND action='off'))""",
                    (event,),
                ).rowcount
                == 1
            )

    def history(self, alerts: bool = False) -> list[Json]:
        condition = (
            "WHERE (result='unverified' OR (result='failed' AND action='off')) AND acknowledged=0" if alerts else ""
        )
        return [
            dict(row)
            for row in self.db.execute(f"""
            SELECT events.*, COALESCE(NULLIF(devices.alias, ''), devices.name) AS name
            FROM events JOIN devices ON devices.id=events.device_id
            {condition} ORDER BY events.at DESC, events.id DESC LIMIT 500
        """)
        ]

    def export_preferences(self) -> list[Json]:
        return [
            {"id": row["id"], "alias": row["alias"], "room": row["room"], "favorite": bool(row["favorite"])}
            for row in self.devices()
        ]

    def restore_preferences(self, rows: Iterable[BackupDevice]) -> int:
        with self.transaction():
            return sum(
                self.db.execute(
                    "UPDATE devices SET alias=?, room=?, favorite=? WHERE id=?",
                    (row.alias, row.room, row.favorite, row.id),
                ).rowcount
                for row in rows
            )

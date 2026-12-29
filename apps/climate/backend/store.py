import json
from pathlib import Path

from local_home.command_state import recovered_receipts
from local_home.contracts import Json
from local_home.storage import SQLiteStore


class Store(SQLiteStore):
    def __init__(self, path: Path) -> None:
        super().__init__(
            path,
            (
                "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS history (id TEXT PRIMARY KEY, time REAL NOT NULL, body TEXT NOT NULL)",
                "CREATE INDEX IF NOT EXISTS history_time ON history(time DESC)",
            ),
            wal=True,
            rows=True,
        )

    def all(self, table: str) -> dict[str, Json]:
        return {
            row["id"]: json.loads(row["body"])
            for row in self.db.execute(f"SELECT id, body FROM {table} ORDER BY rowid")
        }

    def get(self, table: str, id: str) -> Json | None:
        row = self.db.execute(f"SELECT body FROM {table} WHERE id=?", (id,)).fetchone()
        return json.loads(row["body"]) if row else None

    def put(self, table: str, id: str, data: Json) -> None:
        self.db.execute(
            f"INSERT INTO {table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
            (id, json.dumps(data)),
        )

    def remove(self, table: str, id: str) -> None:
        self.db.execute(f"DELETE FROM {table} WHERE id=?", (id,))

    def receipts(self) -> list[Json]:
        return [
            json.loads(row["body"])
            for row in self.db.execute("SELECT body FROM history ORDER BY time DESC, rowid DESC LIMIT 250")
        ]

    def record(self, id: str, data: Json) -> None:
        self.db.execute(
            "INSERT INTO history VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
            (id, data["time"], json.dumps(data)),
        )

    def recover(self) -> None:
        with self.transaction():
            pending = self.db.execute(
                "SELECT id, body FROM history WHERE json_extract(body,'$.status')='sending'"
            ).fetchall()
            for identity, receipt in recovered_receipts(
                ((row["id"], json.loads(row["body"])) for row in pending), sending="sending", uncertain="unknown"
            ):
                self.record(identity, receipt)

    def prune(self, before: float) -> None:
        with self.transaction():
            self.db.execute("DELETE FROM history WHERE time < ?", (before,))

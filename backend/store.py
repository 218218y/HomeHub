import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path


class Store:
    database_errors = (sqlite3.Error,)

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS history (
                id TEXT PRIMARY KEY, time REAL NOT NULL, body TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS history_time ON history(time DESC);
        """)

    @contextmanager
    def transaction(self):
        with self.db:
            yield

    def all(self, table):
        return {row["id"]: json.loads(row["body"]) for row in
                self.db.execute(f"SELECT id, body FROM {table} ORDER BY rowid")}

    def get(self, table, id):
        row = self.db.execute(f"SELECT body FROM {table} WHERE id=?", (id,)).fetchone()
        return json.loads(row["body"]) if row else None

    def put(self, table, id, data):
        self.db.execute(f"INSERT INTO {table}(id,body) VALUES(?,?) "
                        "ON CONFLICT(id) DO UPDATE SET body=excluded.body", (id, json.dumps(data)))

    def remove(self, table, id):
        self.db.execute(f"DELETE FROM {table} WHERE id=?", (id,))

    def receipts(self):
        return [json.loads(row["body"]) for row in self.db.execute(
            "SELECT body FROM history ORDER BY time DESC, rowid DESC LIMIT 250")]

    def record(self, id, data):
        self.db.execute("INSERT INTO history VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
                        (id, data["time"], json.dumps(data)))

    def recover(self):
        with self.transaction():
            for row in self.db.execute("SELECT id, body FROM history WHERE json_extract(body,'$.status')='sending'"):
                receipt = json.loads(row["body"])
                self.record(row["id"], {**receipt, "status": "unknown"})

    def prune(self, before):
        with self.transaction():
            self.db.execute("DELETE FROM history WHERE time < ?", (before,))

import sqlite3
import time


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT NOT NULL,
                alias TEXT NOT NULL DEFAULT '', room TEXT NOT NULL DEFAULT '',
                favorite INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, action TEXT NOT NULL,
                result TEXT NOT NULL, at REAL NOT NULL
            );
        """)

    def remember(self, uid, name, model):
        with self.db:
            self.db.execute("""
                INSERT INTO devices (id, name, model) VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name=excluded.name, model=excluded.model
            """, (uid, name, model))

    def preferences(self, uid, alias, room, favorite):
        with self.db:
            return self.db.execute(
                "UPDATE devices SET alias=?, room=?, favorite=? WHERE id=?",
                (alias, room, favorite, uid),
            ).rowcount == 1

    def devices(self):
        return [dict(row) for row in self.db.execute(
            "SELECT * FROM devices ORDER BY favorite DESC, room, name, id"
        )]

    def record(self, uid, action, result):
        with self.db:
            cursor = self.db.execute(
                "INSERT INTO events(device_id, action, result, at) VALUES (?, ?, ?, ?)",
                (uid, action, result, time.time()),
            )
            self.db.execute("DELETE FROM events WHERE id <= ?", (cursor.lastrowid - 500,))

    def history(self):
        return [dict(row) for row in self.db.execute("""
            SELECT events.*, COALESCE(NULLIF(devices.alias, ''), devices.name) AS name
            FROM events JOIN devices ON devices.id=events.device_id
            ORDER BY events.id DESC LIMIT 30
        """)]

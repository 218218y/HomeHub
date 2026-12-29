"""The purifiers of the home as they are saved, with the measurements and the tokens that belong to them."""

import os
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
from uuid import uuid4

import pywintypes
import win32crypt

from local_home.contracts import Json
from local_home.storage import SQLiteStore

MOST_DEVICES = 16

SCHEMA = (
    "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, model TEXT NOT NULL, ip TEXT UNIQUE NOT NULL, "
    "name TEXT NOT NULL, room TEXT NOT NULL, credential TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS samples (device TEXT NOT NULL, minute INTEGER NOT NULL, pm25 REAL NOT NULL, "
    "PRIMARY KEY (device, minute)) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS pending_imports (id TEXT PRIMARY KEY, model TEXT NOT NULL, ip TEXT UNIQUE NOT NULL, "
    "name TEXT NOT NULL, room TEXT NOT NULL, credential TEXT NOT NULL)",
)


class DeviceError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code


class Vault:
    def __init__(self, directory: Path) -> None:
        self.directory = directory

    def path(self, identity: str) -> Path:
        if len(identity) != 32 or any(char not in "0123456789abcdef" for char in identity):
            raise ValueError("Invalid credential reference")
        return self.directory / (identity + ".dpapi")

    def put(self, identity: str, token: bytes) -> None:
        path = self.path(identity)
        path.parent.mkdir(parents=True, exist_ok=True)
        encrypted = win32crypt.CryptProtectData(token, "HomeHub AirCare", None, None, None, 1)
        stage = path.with_name(uuid4().hex + ".tmp")
        try:
            with stage.open("xb") as file:
                file.write(encrypted)
                file.flush()
                os.fsync(file.fileno())
            stage.replace(path)
        finally:
            stage.unlink(missing_ok=True)

    def get(self, identity: str) -> bytes | None:
        try:
            with self.path(identity).open("rb") as file:
                blob = file.read(4097)
            if len(blob) > 4096:
                return None
            token: bytes = win32crypt.CryptUnprotectData(blob, None, None, None, 1)[1]
            return token if len(token) == 16 else None
        except (OSError, pywintypes.error, ValueError):
            return None

    def revoke(self, identity: str) -> None:
        self.path(identity).unlink(missing_ok=True)


@dataclass(frozen=True)
class Purifier:
    identity: str
    model: str
    ip: str
    name: str
    room: str
    token: bytes = field(repr=False)


class Registry(SQLiteStore):
    def __init__(self, path: Path, vault: Vault) -> None:
        super().__init__(path, SCHEMA, wal=True, rows=True)
        self.vault = vault

    def entries(self) -> list[sqlite3.Row]:
        return self.db.execute("SELECT * FROM devices ORDER BY name, id").fetchall()

    def waiting(self) -> list[sqlite3.Row]:
        """The purifiers that were chosen from the account and did not answer here yet."""
        return self.db.execute("SELECT * FROM pending_imports ORDER BY name,id").fetchall()

    def _row(self, table: str, identity: str) -> sqlite3.Row | None:
        row: sqlite3.Row | None = self.db.execute(f"SELECT * FROM {table} WHERE id=?", (identity,)).fetchone()
        return row

    def active(self, identity: str) -> sqlite3.Row | None:
        return self._row("devices", identity)

    def pending(self, identity: str) -> sqlite3.Row | None:
        return self._row("pending_imports", identity)

    def entry(self, identity: str) -> sqlite3.Row:
        row = self.active(identity)
        if row is None:
            raise DeviceError("notFound")
        return row

    def known(self, identity: str) -> sqlite3.Row:
        row = self.active(identity) or self.pending(identity)
        if row is None:
            raise DeviceError("notFound")
        return row

    def check_slot(self, identity: str, ip: str) -> None:
        for table in ("devices", "pending_imports"):
            if self.db.execute(f"SELECT id FROM {table} WHERE ip=? AND id<>?", (ip, identity)).fetchone():
                raise DeviceError("addressInUse")
        if (
            self.active(identity) is None
            and self.pending(identity) is None
            and len(self.entries()) + len(self.waiting()) >= MOST_DEVICES
        ):
            raise DeviceError("deviceLimit")

    def register(self, purifier: Purifier) -> None:
        """Keep a purifier that answered, in place of what was kept or waited under its identity."""
        self._save(
            purifier,
            "INSERT INTO devices VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
            "model=excluded.model,ip=excluded.ip,name=excluded.name,room=excluded.room,credential=excluded.credential",
        )

    def queue(self, purifier: Purifier) -> None:
        """Keep a purifier until it answers."""
        self._save(purifier, "INSERT INTO pending_imports VALUES (?,?,?,?,?,?)")

    def _save(self, purifier: Purifier, statement: str) -> None:
        identity = purifier.identity
        replaced = [row for row in (self.active(identity), self.pending(identity)) if row is not None]
        credential = uuid4().hex
        self.vault.put(credential, purifier.token)
        try:
            with self.transaction():
                self.db.execute("DELETE FROM pending_imports WHERE id=?", (identity,))
                self.db.execute(
                    statement, (identity, purifier.model, purifier.ip, purifier.name, purifier.room, credential)
                )
        except BaseException:
            self.vault.revoke(credential)
            raise
        for row in replaced:
            try:
                self.vault.revoke(row["credential"])
            except OSError:
                # A previous reference must never be used by the current database.
                pass

    def forget(self, identity: str) -> None:
        self.vault.revoke(self.known(identity)["credential"])
        with self.transaction():
            self.db.execute("DELETE FROM devices WHERE id=?", (identity,))
            self.db.execute("DELETE FROM pending_imports WHERE id=?", (identity,))

    def move(self, identity: str, old: str, new: str) -> list[str]:
        """Give a purifier its new address, and return the identities of the entries that held it."""
        # An entry still holding the new address is out of date, because this
        # device has just answered there. Give it the vacated address; its own
        # token check decides on the next read whether it is really there.
        tables = ("devices", "pending_imports")
        holders = [
            row["id"]
            for table in tables
            for row in self.db.execute(f"SELECT id FROM {table} WHERE ip=? AND id<>?", (new, identity))
        ]
        with self.transaction():
            self.db.execute("UPDATE devices SET ip='' WHERE id=?", (identity,))
            for table in tables:
                self.db.execute(f"UPDATE {table} SET ip=? WHERE ip=? AND id<>?", (old, new, identity))
            self.db.execute("UPDATE devices SET ip=? WHERE id=?", (new, identity))
        return holders

    def add_sample(self, identity: str, minute: int, pm25: float) -> None:
        with self.transaction():
            self.db.execute(
                "INSERT OR IGNORE INTO samples (device,minute,pm25) VALUES (?,?,?)", (identity, minute, pm25)
            )

    def samples(self, identity: str, since: int) -> list[Json]:
        return [
            {"time": row["minute"] * 60, "pm25": row["pm25"]}
            for row in self.db.execute(
                "SELECT minute, pm25 FROM samples WHERE device=? AND minute>=? ORDER BY minute", (identity, since)
            )
        ]

    def drop_samples(self, before: int) -> None:
        with self.transaction():
            self.db.execute("DELETE FROM samples WHERE minute<?", (before,))

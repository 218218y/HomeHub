import asyncio
import os
from pathlib import Path
from time import time
from uuid import uuid4

import pywintypes
import win32crypt
from local_home.command_state import CommandAttempt, command_outcome, verify_readback
from local_home.storage import SQLiteStore

from miot import ConnectionFailure, FIELDS, IdentityMismatch, Session


SCHEMA = (
    "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, model TEXT NOT NULL, ip TEXT UNIQUE NOT NULL, "
    "name TEXT NOT NULL, room TEXT NOT NULL, credential TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS samples (device TEXT NOT NULL, minute INTEGER NOT NULL, pm25 REAL NOT NULL, "
    "PRIMARY KEY (device, minute)) WITHOUT ROWID",
)


class Vault:
    def __init__(self, directory):
        self.directory = Path(directory)

    def path(self, identity):
        if not isinstance(identity, str) or len(identity) != 32 or any(char not in "0123456789abcdef" for char in identity):
            raise ValueError("Invalid credential reference")
        return self.directory / (identity + ".dpapi")

    def put(self, identity, token):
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

    def get(self, identity):
        try:
            with self.path(identity).open("rb") as file:
                blob = file.read(4097)
            if len(blob) > 4096:
                return None
            _, token = win32crypt.CryptUnprotectData(blob, None, None, None, 1)
            return token if len(token) == 16 else None
        except (OSError, pywintypes.error, ValueError):
            return None

    def revoke(self, identity):
        self.path(identity).unlink(missing_ok=True)


class DeviceError(Exception):
    def __init__(self, code):
        self.code = code


def snapshot(session):
    values = {}
    names = list(FIELDS)
    for index in range(0, len(names), 5):
        try:
            values.update(session.read(names[index:index + 5]))
        except ConnectionFailure:
            if not values:
                raise
            break
    if not values:
        raise ConnectionFailure()
    return values


class Devices:
    def __init__(self, data, vault, *, connection=Session):
        self.store = SQLiteStore(data, SCHEMA, wal=True, rows=True)
        self.db = self.store.db
        self.vault = vault
        self.connection = connection
        self.readings = {}
        self.locks = {}
        self.registration = asyncio.Lock()

    def entries(self):
        return self.db.execute("SELECT * FROM devices ORDER BY name, id").fetchall()

    def entry(self, identity):
        row = self.db.execute("SELECT * FROM devices WHERE id=?", (identity,)).fetchone()
        if row is None:
            raise DeviceError("notFound")
        return row

    def lock(self, identity):
        return self.locks.setdefault(identity, asyncio.Lock())

    def view(self, row):
        reading = self.readings.get(row["id"], {"availability": "waiting", "checkedAt": None, "values": {}})
        return {**{field: row[field] for field in ("id", "model", "ip", "name", "room")}, **reading,
                "controls": [name for name in reading["values"] if FIELDS[name].writable] if reading["availability"] == "online" else []}

    def history(self, identity):
        self.entry(identity)
        start = int(time()) // 60 - 24 * 60
        return [{"time": row["minute"] * 60, "pm25": row["pm25"]} for row in self.db.execute(
            "SELECT minute, pm25 FROM samples WHERE device=? AND minute>=? ORDER BY minute", (identity, start))]

    def record(self, identity, values):
        now = int(time())
        self.readings[identity] = {"availability": "online", "checkedAt": now, "values": values}
        if "pm25" in values:
            with self.store.transaction():
                self.db.execute("INSERT OR IGNORE INTO samples (device,minute,pm25) VALUES (?,?,?)", (identity, now // 60, values["pm25"]))

    def unavailable(self, identity, reason):
        self.readings[identity] = {**self.readings.get(identity, {"checkedAt": None, "values": {}}), "availability": reason}

    async def add(self, ip, token, name, room, expected=None):
        if self.registration.locked():
            raise DeviceError("busy")
        async with self.registration:
            if expected is not None:
                self.entry(expected)

            def inspect():
                with self.connection(ip, token, expected) as session:
                    identity, model = session.identify()
                    return identity, model, snapshot(session)

            identity, model, values = await asyncio.to_thread(inspect)
            async with self.lock(identity):
                current = self.db.execute("SELECT * FROM devices WHERE id=?", (identity,)).fetchone()
                if current and expected is None:
                    raise DeviceError("alreadyRegistered")
                if expected is not None and expected != identity:
                    raise IdentityMismatch()
                if len(self.entries()) >= 16 and current is None:
                    raise DeviceError("deviceLimit")
                if self.db.execute("SELECT id FROM devices WHERE ip=? AND id<>?", (ip, identity)).fetchone():
                    raise DeviceError("addressInUse")
                credential = current["credential"] if current else uuid4().hex
                self.vault.put(credential, token)
                try:
                    with self.store.transaction():
                        self.db.execute("INSERT INTO devices VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                                        "model=excluded.model,ip=excluded.ip,name=excluded.name,room=excluded.room",
                                        (identity, model, ip, name, room, credential))
                except BaseException:
                    if current is None:
                        self.vault.revoke(credential)
                    raise
                self.record(identity, values)
                return self.view(self.entry(identity))

    async def remove(self, identity):
        async with self.registration, self.lock(identity):
            row = self.entry(identity)
            self.vault.revoke(row["credential"])
            with self.store.transaction():
                self.db.execute("DELETE FROM devices WHERE id=?", (identity,))
            self.readings.pop(identity, None)

    async def refresh(self, identity):
        self.entry(identity)
        async with self.lock(identity):
            row = self.entry(identity)
            token = self.vault.get(row["credential"])
            if token is None:
                self.unavailable(identity, "needsAuthorization")
            else:
                def inspect():
                    with self.connection(row["ip"], token, identity) as session:
                        return snapshot(session)
                try:
                    self.record(identity, await asyncio.to_thread(inspect))
                except IdentityMismatch:
                    self.unavailable(identity, "identityMismatch")
                except ConnectionFailure:
                    self.unavailable(identity, "offline")
            return self.view(row)

    async def monitor(self, beat):
        while True:
            # A slow or disconnected device is isolated from the other purifiers.
            results = await asyncio.gather(*(self.refresh(row["id"]) for row in self.entries()), return_exceptions=True)
            for result in results:
                if isinstance(result, Exception) and not isinstance(result, DeviceError):
                    raise result
            with self.store.transaction():
                self.db.execute("DELETE FROM samples WHERE minute<?", (int(time()) // 60 - 7 * 24 * 60,))
            beat()
            await asyncio.sleep(25)

    async def command(self, identity, field, value):
        row = self.entry(identity)
        prop = FIELDS.get(field)
        if not prop or not prop.writable or not prop.valid(value):
            return command_outcome("unsupported")
        lock = self.lock(identity)
        if lock.locked():
            return command_outcome("busy")
        async with lock:
            token = self.vault.get(row["credential"])
            if token is None:
                self.unavailable(identity, "needsAuthorization")
                return command_outcome("offline")
            peer = self.connection(row["ip"], token, identity)
            try:
                await asyncio.to_thread(peer.__enter__)
            except IdentityMismatch:
                self.unavailable(identity, "identityMismatch")
                return command_outcome("offline")
            except ConnectionFailure:
                self.unavailable(identity, "offline")
                return command_outcome("offline")
            try:
                async def read():
                    return await asyncio.to_thread(peer.read, [field])

                try:
                    before = await read()
                except ConnectionFailure:
                    return command_outcome("offline")
                if field not in before:
                    return command_outcome("unsupported")
                if before[field] == value:
                    return command_outcome("verified")
                attempt = CommandAttempt()
                async def write():
                    await asyncio.to_thread(peer.write, field, value)

                try:
                    await attempt.send(write)
                except ConnectionFailure:
                    pass
                verified = await verify_readback(read, lambda fields: fields.get(field) == value,
                                                 delays=(0.20, 0.40), errors=(ConnectionFailure,))
                if verified.matched:
                    attempt.verify()
                    if identity in self.readings:
                        self.readings[identity]["values"].update(verified.value)
                    return command_outcome(attempt.finish())
                self.unavailable(identity, "unverified")
                # A negative or absent acknowledgment after dispatch is still not an invitation to replay it.
                return command_outcome(attempt.finish())
            finally:
                peer.__exit__(None, None, None)

import asyncio
import os
from pathlib import Path
from time import monotonic, time
from uuid import uuid4

import pywintypes
import win32crypt

from local_home.command_state import CommandAttempt, command_outcome, verify_readback
from local_home.storage import SQLiteStore
from local_home.task_lifecycle import cancel_tasks, drain_tasks
from miot import FIELDS, MODELS, ConnectionFailure, IdentityMismatch, Session, locate

ACTIVE_INTERVAL = 5
BACKGROUND_INTERVAL = 25
VIEW_LEASE = 15
# Longer than the background interval, so that a page never opens on a reading that is already called stale.
STALE_AFTER = 45
# How many times one refresh tries a purifier that has just answered, before it is called offline.
READ_ATTEMPTS = 3
# How often an unreachable purifier is searched for at a new address.
SEARCH_INTERVAL = 600

SCHEMA = (
    "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, model TEXT NOT NULL, ip TEXT UNIQUE NOT NULL, "
    "name TEXT NOT NULL, room TEXT NOT NULL, credential TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS samples (device TEXT NOT NULL, minute INTEGER NOT NULL, pm25 REAL NOT NULL, "
    "PRIMARY KEY (device, minute)) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS pending_imports (id TEXT PRIMARY KEY, model TEXT NOT NULL, ip TEXT UNIQUE NOT NULL, "
    "name TEXT NOT NULL, room TEXT NOT NULL, credential TEXT NOT NULL)",
)


class Vault:
    def __init__(self, directory):
        self.directory = Path(directory)

    def path(self, identity):
        if (
            not isinstance(identity, str)
            or len(identity) != 32
            or any(char not in "0123456789abcdef" for char in identity)
        ):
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


# Read the operating mode and its related properties together. A valid write
# range is not the same thing as a value currently reported by the firmware.
MODE_FIELDS = ("mode", "favoriteLevel", "favoriteSpeed", "fanLevel", "manualLevel")
FAVORITE_FIELDS = frozenset({"favoriteLevel", "favoriteSpeed"})
LEVEL_FIELDS = frozenset({"fanLevel", "manualLevel"})
REQUIRED_MODE = {**dict.fromkeys(FAVORITE_FIELDS, 2), **dict.fromkeys(LEVEL_FIELDS, 3)}


def controls_for(model, values):
    controls = {name for name in values if FIELDS[name].writable and name not in REQUIRED_MODE}
    mode = values.get("mode")
    if mode == 2 and model in MODELS:
        # Both profiles document these absolute writes. A custom RPM can leave
        # no valid preset level; a missing read must not prevent choosing one.
        controls.update(FAVORITE_FIELDS)
    elif mode == 3:
        controls.update(name for name in LEVEL_FIELDS if name in values)
    return [name for name in FIELDS if name in controls]


ALL_FIELDS = (*MODE_FIELDS, *(name for name in FIELDS if name not in MODE_FIELDS))


def read_groups(session, names, values):
    """Read `names` in groups of five into `values`, and return the names that were not answered."""
    for index in range(0, len(names), 5):
        try:
            values.update(session.read(list(names[index : index + 5])))
        except ConnectionFailure:
            return names[index:]
    return ()


def snapshot(session):
    values: dict = {}
    read_groups(session, ALL_FIELDS, values)
    if not values:
        raise ConnectionFailure()
    return values


class Devices:
    def __init__(self, data, vault, *, connection=Session, locator=locate):
        self.store = SQLiteStore(data, SCHEMA, wal=True, rows=True)
        self.db = self.store.db
        self.vault = vault
        self.connection = connection
        self.locator = locator
        self.searched = {}
        self.readings = {}
        self.locks = {}
        self.registration = asyncio.Lock()
        self.viewing = {}
        self.last_poll = {}
        self.commanding = {}
        self.refresh_tasks = {}
        self.stopping = False

    def entries(self):
        return self.db.execute("SELECT * FROM devices ORDER BY name, id").fetchall()

    def pending(self, identity=None):
        query = "SELECT * FROM pending_imports"
        if identity is None:
            return self.db.execute(query + " ORDER BY name,id").fetchall()
        return self.db.execute(query + " WHERE id=?", (identity,)).fetchone()

    def active(self, identity):
        return self.db.execute("SELECT * FROM devices WHERE id=?", (identity,)).fetchone()

    def entry(self, identity):
        row = self.active(identity)
        if row is None:
            raise DeviceError("notFound")
        return row

    def lock(self, identity):
        return self.locks.setdefault(identity, asyncio.Lock())

    def view(self, row):
        reading = self.readings.get(row["id"], {"availability": "waiting", "checkedAt": None, "values": {}})
        if reading["availability"] == "online" and time() - reading["checkedAt"] > STALE_AFTER:
            reading = {**reading, "availability": "stale"}
        return {
            **{field: row[field] for field in ("id", "model", "ip", "name", "room")},
            **reading,
            "controls": controls_for(row["model"], reading["values"]) if reading["availability"] == "online" else [],
        }

    def pending_view(self, row):
        return {
            **{field: row[field] for field in ("id", "model", "ip", "name", "room")},
            "availability": self.readings.get(row["id"], {}).get("availability", "pendingVerification"),
            "checkedAt": None,
            "values": {},
            "controls": [],
        }

    def overview(self, viewing=None):
        rows = self.entries()
        if viewing is not None and rows:
            # A visible browser renews only its selected device. Unknown IDs never create leases.
            identity = rows[0]["id"] if viewing == "first" else viewing
            if any(row["id"] == identity for row in rows):
                self.viewing[identity] = monotonic() + VIEW_LEASE
        return [self.view(row) for row in rows] + [self.pending_view(row) for row in self.pending()]

    def history(self, identity):
        if self.active(identity) is None and self.pending(identity) is None:
            raise DeviceError("notFound")
        start = int(time()) // 60 - 24 * 60
        return [
            {"time": row["minute"] * 60, "pm25": row["pm25"]}
            for row in self.db.execute(
                "SELECT minute, pm25 FROM samples WHERE device=? AND minute>=? ORDER BY minute", (identity, start)
            )
        ]

    def record(self, identity, values):
        now = int(time())
        self.last_poll[identity] = monotonic()
        last_mode = values.get("mode", self.readings.get(identity, {}).get("lastMode"))
        self.readings[identity] = {"availability": "online", "checkedAt": now, "values": values, "lastMode": last_mode}
        if "pm25" in values:
            with self.store.transaction():
                self.db.execute(
                    "INSERT OR IGNORE INTO samples (device,minute,pm25) VALUES (?,?,?)",
                    (identity, now // 60, values["pm25"]),
                )

    def unavailable(self, identity, reason):
        self.readings[identity] = {
            **self.readings.get(identity, {"checkedAt": None, "values": {}}),
            "availability": reason,
        }

    def verify_slot(self, identity, ip):
        for table in ("devices", "pending_imports"):
            if self.db.execute(f"SELECT id FROM {table} WHERE ip=? AND id<>?", (ip, identity)).fetchone():
                raise DeviceError("addressInUse")
        if (
            self.active(identity) is None
            and self.pending(identity) is None
            and len(self.entries()) + len(self.pending()) >= 16
        ):
            raise DeviceError("deviceLimit")

    def remove_old_credential(self, row):
        if row is not None:
            try:
                self.vault.revoke(row["credential"])
            except OSError:
                # A previous reference must never be used by the current database.
                pass

    async def queue_import(self, item):
        async with self.registration, self.lock(item.identity):
            if self.active(item.identity) is not None:
                return "retained"
            old = self.pending(item.identity)
            self.verify_slot(item.identity, item.ip)
            credential = uuid4().hex
            self.vault.put(credential, item.token)
            try:
                with self.store.transaction():
                    self.db.execute(
                        "INSERT OR REPLACE INTO pending_imports VALUES (?,?,?,?,?,?)",
                        (item.identity, item.model, item.ip, item.name, item.room, credential),
                    )
            except BaseException:
                self.vault.revoke(credential)
                raise
            self.readings.pop(item.identity, None)
            self.remove_old_credential(old)
            return "pending"

    async def add(self, ip, token, name, room, expected=None, *, cloud_model=None, pending_reference=None):
        if self.stopping or self.registration.locked():
            raise DeviceError("busy")
        async with self.registration:
            if pending_reference is not None:
                queued = self.pending(expected)
                if queued is None or queued["credential"] != pending_reference:
                    raise DeviceError("notFound")
            if expected is not None and cloud_model is None and not (self.active(expected) or self.pending(expected)):
                raise DeviceError("notFound")

            def inspect():
                with self.connection(ip, token, expected) as session:
                    identity, model = session.identify()
                    if cloud_model is not None and model != cloud_model:
                        raise IdentityMismatch()
                    return identity, model, snapshot(session)

            inspection = asyncio.create_task(asyncio.to_thread(inspect))
            try:
                identity, model, values = await asyncio.shield(inspection)
            except asyncio.CancelledError:
                # Registration must not release its lock while inspection
                # still owns a blocking transport. Never persist on cancellation.
                await drain_tasks((inspection,))
                raise
            async with self.lock(identity):
                if self.stopping:
                    raise DeviceError("busy")
                current = self.active(identity)
                queued = self.pending(identity)
                if current and expected is None:
                    raise DeviceError("alreadyRegistered")
                if expected is not None and expected != identity:
                    raise IdentityMismatch()
                self.verify_slot(identity, ip)
                if cloud_model is not None and current:
                    name, room = current["name"], current["room"]
                credential = uuid4().hex
                self.vault.put(credential, token)
                try:
                    with self.store.transaction():
                        self.db.execute(
                            "INSERT INTO devices VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                            "model=excluded.model,ip=excluded.ip,name=excluded.name,room=excluded.room,credential=excluded.credential",
                            (identity, model, ip, name, room, credential),
                        )
                        self.db.execute("DELETE FROM pending_imports WHERE id=?", (identity,))
                except BaseException:
                    self.vault.revoke(credential)
                    raise
                self.remove_old_credential(current)
                self.remove_old_credential(queued)
                self.record(identity, values)
                return self.view(self.entry(identity))

    async def remove(self, identity):
        async with self.registration, self.lock(identity):
            row = self.active(identity) or self.pending(identity)
            if row is None:
                raise DeviceError("notFound")
            self.vault.revoke(row["credential"])
            with self.store.transaction():
                self.db.execute("DELETE FROM devices WHERE id=?", (identity,))
                self.db.execute("DELETE FROM pending_imports WHERE id=?", (identity,))
            self.readings.pop(identity, None)
            self.last_poll.pop(identity, None)
            self.viewing.pop(identity, None)
            self.searched.pop(identity, None)

    def search_due(self, identity):
        return monotonic() - self.searched.get(identity, -SEARCH_INTERVAL) >= SEARCH_INTERVAL

    async def candidates(self, identity, last_ip):
        """Other addresses that claim this device, at most once per interval."""
        if self.stopping or not self.search_due(identity):
            return []
        self.searched[identity] = monotonic()
        return [ip for ip in await asyncio.to_thread(self.locator, last_ip, identity) if ip != last_ip]

    async def relocate(self, row, token):
        """Follow a purifier to a new address once its own token answers there."""
        identity = row["id"]
        for ip in await self.candidates(identity, row["ip"]):

            def inspect(address=ip):
                with self.connection(address, token, identity) as session:
                    if session.identify() != (identity, row["model"]):
                        raise IdentityMismatch()
                    return snapshot(session)

            try:
                values = await asyncio.to_thread(inspect)
            except ConnectionFailure:
                continue
            async with self.lock(identity):
                current = self.active(identity)
                if (
                    self.stopping
                    or current is None
                    or (current["ip"], current["credential"]) != (row["ip"], row["credential"])
                ):
                    return False
                self.move(identity, row["ip"], ip)
                self.record(identity, values)
            return True
        return False

    def move(self, identity, old, new):
        # An entry still holding the new address is out of date, because this
        # device has just answered there. Give it the vacated address; its own
        # token check decides on the next read whether it is really there.
        tables = ("devices", "pending_imports")
        holders = [
            row["id"]
            for table in tables
            for row in self.db.execute(f"SELECT id FROM {table} WHERE ip=? AND id<>?", (new, identity))
        ]
        with self.store.transaction():
            self.db.execute("UPDATE devices SET ip='' WHERE id=?", (identity,))
            for table in tables:
                self.db.execute(f"UPDATE {table} SET ip=? WHERE ip=? AND id<>?", (old, new, identity))
            self.db.execute("UPDATE devices SET ip=? WHERE id=?", (new, identity))
        for holder in holders:
            self.readings.pop(holder, None)
            self.last_poll.pop(holder, None)

    async def refresh(self, identity):
        if self.stopping:
            raise DeviceError("busy")
        # Single flight per device, independent of executor completion timing.
        # The task owns the I/O and lock; callers only await its result.
        task = self.refresh_tasks.get(identity)
        if task is None or task.done():
            task = asyncio.create_task(self._refresh_once(identity), name=f"aircare:refresh:{identity}")
            self.refresh_tasks[identity] = task
            task.add_done_callback(lambda done: self._refresh_finished(identity, done))
        # A cancelled HTTP request or monitor must not release the device lock
        # while its blocking transport is still running in an executor thread.
        return await asyncio.shield(task)

    def _refresh_finished(self, identity, task):
        if self.refresh_tasks.get(identity) is task:
            del self.refresh_tasks[identity]
        if not task.cancelled():
            # Retrieve errors even if every caller was cancelled. Remaining
            # callers still receive the original exception through shield().
            error = task.exception()
            if error is not None and not isinstance(error, DeviceError):
                task.get_loop().call_exception_handler(
                    {
                        "message": "AirCare refresh failed",
                        "exception": error,
                        "task": task,
                    }
                )

    async def drain_refreshes(self):
        # Stop request producers before calling this during service shutdown.
        # Wait for detached I/O before closing SQLite; do not cancel the tasks.
        await drain_tasks(self.refresh_tasks.values())

    async def drain_operations(self):
        """Fence new work and drain admitted commands and reads before closing SQLite."""
        self.stopping = True
        tasks = (*self.commanding.values(), *self.refresh_tasks.values())
        await drain_tasks(tasks)

    def inspect(self, row, token, known):
        """Read a purifier, and ask again for what it answered last time and does not answer now."""
        values: dict = {}
        left = ALL_FIELDS
        for _ in range(READ_ATTEMPTS):
            try:
                with self.connection(row["ip"], token, row["id"]) as session:
                    left = read_groups(session, left, values)
            except IdentityMismatch:
                raise
            except ConnectionFailure:
                pass
            if not any(name in known for name in left):
                break
        if not values:
            raise ConnectionFailure()
        return values

    async def _refresh_once(self, identity):
        if self.active(identity) is None:
            return await self._refresh_pending(identity)
        async with self.lock(identity):
            row = self.entry(identity)
            self.last_poll[identity] = monotonic()
            token = self.vault.get(row["credential"])
            lost = False
            if token is None:
                self.unavailable(identity, "needsAuthorization")
            else:
                last = self.readings.get(identity, {})
                known = last["values"].keys() if last.get("availability") == "online" else ()
                try:
                    self.record(identity, await asyncio.to_thread(self.inspect, row, token, known))
                except IdentityMismatch:
                    self.unavailable(identity, "identityMismatch")
                    lost = True
                except ConnectionFailure:
                    self.unavailable(identity, "offline")
                    lost = True
            view = self.view(row)
        # The search runs outside the device lock so commands are not held up.
        if lost and await self.relocate(row, token):
            return self.view(self.entry(identity))
        return view

    async def _refresh_pending(self, identity):
        row = self.pending(identity)
        if row is None:
            raise DeviceError("notFound")
        token = self.vault.get(row["credential"])
        if token is None:
            self.unavailable(identity, "needsAuthorization")
            return self.pending_view(row)

        async def verify(ip):
            return await self.add(
                ip,
                token,
                row["name"],
                row["room"],
                identity,
                cloud_model=row["model"],
                pending_reference=row["credential"],
            )

        try:
            return await verify(row["ip"])
        except IdentityMismatch:
            self.unavailable(identity, "identityMismatch")
        except ConnectionFailure:
            pass
        except DeviceError:
            return await self._pending_state(identity)
        # The cloud may still report an address the router has since replaced.
        for ip in await self.candidates(identity, row["ip"]):
            try:
                return await verify(ip)
            except (ConnectionFailure, DeviceError):
                pass
        return await self._pending_state(identity)

    async def _pending_state(self, identity):
        current = self.active(identity)
        if current is not None:
            return self.view(current)
        row = self.pending(identity)
        if row is None:
            raise DeviceError("notFound")
        return self.pending_view(row)

    async def monitor(self, beat):
        # Independent tasks: a slow device or pending import cannot delay other devices.
        active: dict = {}
        pending_task = None
        next_pending = next_cleanup = 0.0

        async def pending_pass():
            for row in self.pending():
                state = self.readings.get(row["id"], {}).get("availability")
                # A mismatch may mean the address now belongs to another device,
                # so it is worth another look whenever a new search is allowed.
                if state != "needsAuthorization" and (state != "identityMismatch" or self.search_due(row["id"])):
                    try:
                        await self.refresh(row["id"])
                    except DeviceError:
                        pass

        try:
            while True:
                now = monotonic()
                for identity, task in list(active.items()):
                    if task.done():
                        del active[identity]
                        try:
                            task.result()
                        except DeviceError:
                            pass
                self.viewing = {identity: expiry for identity, expiry in self.viewing.items() if expiry > now}
                for row in self.entries():
                    identity = row["id"]
                    interval = ACTIVE_INTERVAL if identity in self.viewing else BACKGROUND_INTERVAL
                    if (
                        identity not in active
                        and identity not in self.commanding
                        and not self.lock(identity).locked()
                        and (now - self.last_poll.get(identity, -BACKGROUND_INTERVAL) >= interval)
                    ):
                        active[identity] = asyncio.create_task(self.refresh(identity))
                if pending_task is not None and pending_task.done():
                    pending_task.result()
                    pending_task = None
                    next_pending = now + BACKGROUND_INTERVAL
                if pending_task is None and now >= next_pending:
                    pending_task = asyncio.create_task(pending_pass())
                if now >= next_cleanup:
                    with self.store.transaction():
                        self.db.execute("DELETE FROM samples WHERE minute<?", (int(time()) // 60 - 7 * 24 * 60,))
                    next_cleanup = now + 60
                beat()
                await asyncio.sleep(1)
        finally:
            tasks = list(active.values()) + ([pending_task] if pending_task is not None else [])
            await cancel_tasks(tasks)

    async def command(self, identity, field, value, *, budget_ms=None):
        return await self.execute_commands(identity, [(field, value)], budget_ms=budget_ms)

    async def execute_commands(self, identity, actions, *, budget_ms=None):
        if self.stopping:
            return command_outcome("busy")
        self.entry(identity)
        for field, value in actions:
            prop = FIELDS.get(field)
            if not prop or not prop.writable or not prop.valid(value):
                return command_outcome("unsupported")
        if identity in self.commanding:
            return command_outcome("busy")
        abandoned = asyncio.Event()
        deadline = monotonic() + budget_ms / 1000 if budget_ms is not None else None
        task = asyncio.create_task(
            self._commands(identity, actions, abandoned, deadline), name=f"aircare:command:{identity}"
        )
        self.commanding[identity] = task
        task.add_done_callback(lambda done: self._command_finished(identity, done))
        try:
            # The operation, not the HTTP request, owns the transport and lock.
            # Cancellation before dispatch suppresses the write; after dispatch
            # the owner must finish its readback and close the socket safely.
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            abandoned.set()
            raise

    def _command_finished(self, identity, task):
        if self.commanding.get(identity) is task:
            del self.commanding[identity]
        if not task.cancelled():
            error = task.exception()
            if error is not None and not isinstance(error, DeviceError):
                task.get_loop().call_exception_handler(
                    {
                        "message": "AirCare command failed",
                        "exception": error,
                        "task": task,
                    }
                )

    def record_readback(self, identity, fields, observed):
        reading = self.readings.get(identity)
        if reading is not None:
            # Replace this group, not just the requested value: favorite RPM
            # can invalidate a preset, and mode changes affect both selectors.
            values = {name: value for name, value in reading["values"].items() if name not in fields}
            values.update(observed)
            self.readings[identity] = {
                **reading,
                "values": values,
                "lastMode": observed.get("mode", reading.get("lastMode")),
            }
        self.last_poll.pop(identity, None)

    async def _commands(self, identity, actions, abandoned, deadline=None):
        def canceled():
            return self.stopping or abandoned.is_set() or (deadline is not None and monotonic() >= deadline)

        async with self.lock(identity):
            if canceled():
                return command_outcome("canceled")
            row = self.entry(identity)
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
                if canceled():
                    return command_outcome("canceled")
                if len(actions) > 1:
                    # Check that the entire scheduled configuration is supported
                    # before turning on a purifier. Hold one per-device lock and
                    # one deadline for the full sequence.
                    try:
                        mode_values = await asyncio.to_thread(peer.read, list(MODE_FIELDS))
                        power = await asyncio.to_thread(peer.read, ["power"])
                    except ConnectionFailure:
                        return command_outcome("offline")
                    target = dict(actions)
                    if "power" not in power or "mode" not in mode_values:
                        return command_outcome("unsupported")
                    supported = controls_for(row["model"], {**mode_values, "mode": target["mode"]})
                    if any(field != "power" and field not in supported for field in target):
                        return command_outcome("unsupported")
                completed = 0
                for field, value in actions:
                    result = await self._apply_field(identity, row, peer, field, value, canceled)
                    if result["state"] != "verified":
                        return command_outcome("partial") if completed else result
                    completed += 1
                return command_outcome("verified")
            finally:
                peer.__exit__(None, None, None)

    async def _apply_field(self, identity, row, peer, field, value, canceled):
        fields = list(MODE_FIELDS) if field in MODE_FIELDS else [field]
        required_mode = REQUIRED_MODE.get(field)

        async def read():
            return await asyncio.to_thread(peer.read, fields)

        try:
            before = await read()
        except ConnectionFailure:
            self.unavailable(identity, "offline")
            self.last_poll.pop(identity, None)
            return command_outcome("offline")
        # Recheck the live mode under the device lock, not the browser's
        # potentially outdated selection. Never switch modes implicitly.
        if required_mode is not None and before.get("mode") != required_mode:
            self.record_readback(identity, fields, before)
            return command_outcome("unsupported")
        if field not in controls_for(row["model"], before):
            self.record_readback(identity, fields, before)
            return command_outcome("unsupported")
        if before.get(field) == value:
            self.record_readback(identity, fields, before)
            return command_outcome("verified")
        if canceled():
            return command_outcome("canceled")
        attempt = CommandAttempt()

        async def write():
            await asyncio.to_thread(peer.write, field, value)

        try:
            await attempt.send(write)
        except ConnectionFailure:
            pass
        verified = await verify_readback(
            read,
            lambda observed: (
                observed.get(field) == value and (required_mode is None or observed.get("mode") == required_mode)
            ),
            delays=(0.20, 0.40),
            errors=(ConnectionFailure,),
        )
        if verified.matched:
            attempt.verify()
            self.record_readback(identity, fields, verified.value)
            return command_outcome(attempt.finish())
        if verified.value is not None:
            self.record_readback(identity, fields, verified.value)
        self.last_poll.pop(identity, None)
        self.unavailable(identity, "unverified")
        # A negative or absent acknowledgment after dispatch is still not an invitation to replay it.
        return command_outcome(attempt.finish())

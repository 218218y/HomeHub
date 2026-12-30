import asyncio
import sqlite3
from collections.abc import Callable, Collection, Sequence
from pathlib import Path
from time import monotonic, time

from local_home.command_state import CommandAttempt, CommandOutcome, command_outcome, verify_readback
from local_home.contracts import Guard, Json, no_beat
from local_home.task_lifecycle import cancel_tasks, drain_tasks
from miot import FIELDS, ConnectionFailure, IdentityMismatch, Session, locate
from purifier import ALL_FIELDS, MODE_FIELDS, REQUIRED_MODE, controls_for, read_groups, snapshot
from registry import DeviceError, Purifier, Registry, Vault

ACTIVE_INTERVAL = 5
BACKGROUND_INTERVAL = 25
VIEW_LEASE = 15
# Longer than the background interval, so that a page never opens on a reading that is already called stale.
STALE_AFTER = 45
# How many times one refresh tries a purifier that has just answered, before it is called offline.
READ_ATTEMPTS = 3
# How often an unreachable purifier is searched for at a new address.
SEARCH_INTERVAL = 600


class Devices:
    def __init__(
        self,
        data: Path,
        vault: Vault,
        *,
        connection: Callable[..., Session] = Session,
        locator: Callable[[str, str], list[str]] = locate,
    ) -> None:
        self.registry = Registry(data, vault)
        self.connection = connection
        self.locator = locator
        self.searched: dict[str, float] = {}
        self.readings: dict[str, Json] = {}
        self.locks: dict[str, asyncio.Lock] = {}
        self.registration = asyncio.Lock()
        self.viewing: dict[str, float] = {}
        self.last_poll: dict[str, float] = {}
        self.commanding: dict[str, asyncio.Task[CommandOutcome]] = {}
        self.refresh_tasks: dict[str, asyncio.Task[Json]] = {}
        self.stopping = False

    def lock(self, identity: str) -> asyncio.Lock:
        return self.locks.setdefault(identity, asyncio.Lock())

    def view(self, row: sqlite3.Row) -> Json:
        reading = self.readings.get(row["id"], {"availability": "waiting", "checkedAt": None, "values": {}})
        if reading["availability"] == "online" and time() - reading["checkedAt"] > STALE_AFTER:
            reading = {**reading, "availability": "stale"}
        return {
            **{field: row[field] for field in ("id", "model", "ip", "name", "room")},
            **reading,
            "controls": controls_for(row["model"], reading["values"]) if reading["availability"] == "online" else [],
        }

    def pending_view(self, row: sqlite3.Row) -> Json:
        return {
            **{field: row[field] for field in ("id", "model", "ip", "name", "room")},
            "availability": self.readings.get(row["id"], {}).get("availability", "pendingVerification"),
            "checkedAt": None,
            "values": {},
            "controls": [],
        }

    def overview(self, viewing: str | None = None) -> list[Json]:
        rows = self.registry.entries()
        if viewing is not None and rows:
            # A visible browser renews only its selected device. Unknown IDs never create leases.
            identity = rows[0]["id"] if viewing == "first" else viewing
            if any(row["id"] == identity for row in rows):
                self.viewing[identity] = monotonic() + VIEW_LEASE
        return [self.view(row) for row in rows] + [self.pending_view(row) for row in self.registry.waiting()]

    def history(self, identity: str, *, days: int = 1) -> list[Json]:
        self.registry.known(identity)
        return self.registry.samples(identity, int(time()) // 60 - days * 24 * 60)

    def record(self, identity: str, values: Json) -> None:
        now = int(time())
        self.last_poll[identity] = monotonic()
        last_mode = values.get("mode", self.readings.get(identity, {}).get("lastMode"))
        self.readings[identity] = {"availability": "online", "checkedAt": now, "values": values, "lastMode": last_mode}
        if "pm25" in values:
            self.registry.add_sample(identity, now // 60, values["pm25"])

    def unavailable(self, identity: str, reason: str) -> None:
        self.readings[identity] = {
            **self.readings.get(identity, {"checkedAt": None, "values": {}}),
            "availability": reason,
        }

    async def queue_import(self, purifier: Purifier) -> str:
        identity = purifier.identity
        async with self.registration, self.lock(identity):
            if self.registry.active(identity) is not None:
                return "retained"
            self.registry.check_slot(identity, purifier.ip)
            self.registry.queue(purifier)
            self.readings.pop(identity, None)
            return "pending"

    async def add(
        self,
        ip: str,
        token: bytes,
        name: str,
        room: str,
        expected: str | None = None,
        *,
        cloud_model: str | None = None,
        pending_reference: str | None = None,
    ) -> Json:
        if self.stopping or self.registration.locked():
            raise DeviceError("busy")
        async with self.registration:
            if expected is not None and pending_reference is not None:
                queued = self.registry.pending(expected)
                if queued is None or queued["credential"] != pending_reference:
                    raise DeviceError("notFound")
            if expected is not None and cloud_model is None:
                self.registry.known(expected)

            def inspect() -> tuple[str, str, Json]:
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
                current = self.registry.active(identity)
                if current and expected is None:
                    raise DeviceError("alreadyRegistered")
                if expected is not None and expected != identity:
                    raise IdentityMismatch()
                self.registry.check_slot(identity, ip)
                if cloud_model is not None and current:
                    name, room = current["name"], current["room"]
                self.registry.register(Purifier(identity, model, ip, name, room, token))
                self.record(identity, values)
                return self.view(self.registry.entry(identity))

    async def remove(self, identity: str) -> None:
        async with self.registration, self.lock(identity):
            self.registry.forget(identity)
            self.readings.pop(identity, None)
            self.last_poll.pop(identity, None)
            self.viewing.pop(identity, None)
            self.searched.pop(identity, None)

    def search_due(self, identity: str) -> bool:
        return monotonic() - self.searched.get(identity, -SEARCH_INTERVAL) >= SEARCH_INTERVAL

    async def candidates(self, identity: str, last_ip: str) -> list[str]:
        """Other addresses that claim this device, at most once per interval."""
        if self.stopping or not self.search_due(identity):
            return []
        self.searched[identity] = monotonic()
        return [ip for ip in await asyncio.to_thread(self.locator, last_ip, identity) if ip != last_ip]

    async def relocate(self, row: sqlite3.Row, token: bytes) -> bool:
        """Follow a purifier to a new address once its own token answers there."""
        identity = row["id"]
        for ip in await self.candidates(identity, row["ip"]):

            def inspect(address: str = ip) -> Json:
                with self.connection(address, token, identity) as session:
                    if session.identify() != (identity, row["model"]):
                        raise IdentityMismatch()
                    return snapshot(session)

            try:
                values = await asyncio.to_thread(inspect)
            except ConnectionFailure:
                continue
            async with self.lock(identity):
                current = self.registry.active(identity)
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

    def move(self, identity: str, old: str, new: str) -> None:
        for holder in self.registry.move(identity, old, new):
            self.readings.pop(holder, None)
            self.last_poll.pop(holder, None)

    async def refresh(self, identity: str) -> Json:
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

    def _refresh_finished(self, identity: str, task: asyncio.Task[Json]) -> None:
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

    async def drain_refreshes(self) -> None:
        # Stop request producers before calling this during service shutdown.
        # Wait for detached I/O before closing SQLite; do not cancel the tasks.
        await drain_tasks(self.refresh_tasks.values())

    async def drain_operations(self) -> None:
        """Fence new work and drain admitted commands and reads before closing SQLite."""
        self.stopping = True
        tasks = (*self.commanding.values(), *self.refresh_tasks.values())
        await drain_tasks(tasks)

    def inspect(self, row: sqlite3.Row, token: bytes, known: Collection[str]) -> Json:
        """Read a purifier, and ask again for what it answered last time and does not answer now."""
        values: Json = {}
        left: Sequence[str] = ALL_FIELDS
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

    async def _refresh_once(self, identity: str) -> Json:
        if self.registry.active(identity) is None:
            return await self._refresh_pending(identity)
        async with self.lock(identity):
            row = self.registry.entry(identity)
            self.last_poll[identity] = monotonic()
            token = self.registry.vault.get(row["credential"])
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
        if lost and token is not None and await self.relocate(row, token):
            return self.view(self.registry.entry(identity))
        return view

    async def _refresh_pending(self, identity: str) -> Json:
        row = self.registry.pending(identity)
        if row is None:
            raise DeviceError("notFound")
        token = self.registry.vault.get(row["credential"])
        if token is None:
            self.unavailable(identity, "needsAuthorization")
            return self.pending_view(row)

        async def verify(ip: str) -> Json:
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

    async def _pending_state(self, identity: str) -> Json:
        current = self.registry.active(identity)
        if current is not None:
            return self.view(current)
        row = self.registry.pending(identity)
        if row is None:
            raise DeviceError("notFound")
        return self.pending_view(row)

    async def monitor(self, beat: Callable[[], None] = no_beat) -> None:
        # Independent tasks: a slow device or pending import cannot delay other devices.
        active: dict[str, asyncio.Task[Json]] = {}
        pending_task: asyncio.Task[None] | None = None
        next_pending = next_cleanup = 0.0

        async def pending_pass() -> None:
            for row in self.registry.waiting():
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
                for row in self.registry.entries():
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
                    self.registry.drop_samples(int(time()) // 60 - 7 * 24 * 60)
                    next_cleanup = now + 60
                beat()
                await asyncio.sleep(1)
        finally:
            tasks = list(active.values()) + ([pending_task] if pending_task is not None else [])
            await cancel_tasks(tasks)

    async def command(
        self, identity: str, field: str, value: object, *, budget_ms: int | None = None
    ) -> CommandOutcome:
        return await self.execute_commands(identity, [(field, value)], budget_ms=budget_ms)

    async def execute_commands(
        self, identity: str, actions: Sequence[tuple[str, object]], *, budget_ms: int | None = None
    ) -> CommandOutcome:
        if self.stopping:
            return command_outcome("busy")
        self.registry.entry(identity)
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

    def _command_finished(self, identity: str, task: asyncio.Task[CommandOutcome]) -> None:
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

    def record_readback(self, identity: str, fields: Collection[str], observed: Json) -> None:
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

    async def _commands(
        self,
        identity: str,
        actions: Sequence[tuple[str, object]],
        abandoned: asyncio.Event,
        deadline: float | None = None,
    ) -> CommandOutcome:
        def canceled() -> bool:
            return self.stopping or abandoned.is_set() or (deadline is not None and monotonic() >= deadline)

        async with self.lock(identity):
            if canceled():
                return command_outcome("canceled")
            row = self.registry.entry(identity)
            token = self.registry.vault.get(row["credential"])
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

    async def _apply_field(
        self, identity: str, row: sqlite3.Row, peer: Session, field: str, value: object, canceled: Guard
    ) -> CommandOutcome:
        fields = list(MODE_FIELDS) if field in MODE_FIELDS else [field]
        required_mode = REQUIRED_MODE.get(field)

        async def read() -> Json:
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

        async def write() -> None:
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
        if verified.value is not None:
            self.record_readback(identity, fields, verified.value)
        if verified.matched:
            attempt.verify()
            return command_outcome(attempt.finish())
        self.last_poll.pop(identity, None)
        self.unavailable(identity, "unverified")
        # A negative or absent acknowledgment after dispatch is still not an invitation to replay it.
        return command_outcome(attempt.finish())

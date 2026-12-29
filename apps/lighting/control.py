import asyncio
import functools
from collections import deque
from collections.abc import Callable
from contextlib import suppress
from dataclasses import asdict
from time import monotonic, time
from typing import Any, Protocol

import lan
from lamp_state import Refused, commands_for, equal, normalized
from local_home.command_state import CommandAttempt
from local_home.contracts import Guard, Json, Report, no_beat
from models import Action
from store import Store


class RateLimit(Exception):
    pass


class Transport(Protocol):
    """The network side of a lamp: the module `lan`, or a lamp that exists only in memory."""

    async def discover(self, address: str | None = None, /) -> tuple[dict[str, lan.Device], int, int]: ...
    def AsyncBulb(self, address: str, /, *, port: int, auto_on: bool) -> Any: ...
    async def read(self, bulb: Any, /) -> Json: ...
    async def command(self, bulb: Any, method: str, parameters: list[Any], /) -> list[Any]: ...


class Controller:
    def __init__(self, store: Store, *, transport: Transport = lan) -> None:
        self.store = store
        self.transport = transport
        self.device: Json | None = store.get("settings", "device")
        last = store.get("settings", "last_state") or {}
        self.state: Json = last.get("state", {})
        self.seen: float | None = last.get("seen")
        self.online = False
        self.identified = False
        self.bulb: Any = None
        self.gate = asyncio.Lock()
        self.events: set[asyncio.Event] = set()
        self.wake = asyncio.Event()
        self.calls: deque[float] = deque()
        self.generations: dict[str, int] = {}
        self.last_override: dict[str, float] = {}
        self.last_scan = -float("inf")
        self.next_connect = 0.0
        self.pending = False

    def changed(self) -> None:
        for event in self.events:
            event.set()

    def reachable(self, device: str) -> bool:
        return self.online and self.device is not None and self.device["id"] == device

    def known(self) -> Json:
        if self.device is None:
            raise OSError("המנורה אינה זמינה")
        return self.device

    def override(self, identity: str) -> int:
        self.generations[identity] = self.generations.get(identity, 0) + 1
        self.last_override[identity] = time()
        return self.generations[identity]

    def push(self, event: Json) -> None:
        if any(key in event for key in lan.PROPERTIES):
            self.wake.set()

    def resolve_action(self, action: Json) -> Json | None:
        if "profile" not in action:
            return dict(action)
        saved = self.store.get("profiles", action["profile"])
        return saved["action"] if saved else None

    async def close(self) -> None:
        if self.bulb is not None:
            bulb, self.bulb = self.bulb, None
            with suppress(*lan.ERRORS):
                async with asyncio.timeout(lan.OP_TIMEOUT):
                    await bulb.async_stop_listening()

    async def identify(self, address: str | None = None) -> Json:
        found, count, searched = await self.transport.discover(address)
        async with self.gate:
            current_id = self.device and self.device["id"]
            candidate = (
                found.get(current_id) if current_id else (next(iter(found.values())) if len(found) == 1 else None)
            )
            if candidate:
                item = asdict(candidate)
                if self.device and item["ip"] != self.device["ip"]:
                    await self.close()
                    self.online = False
                self.device = item
                self.identified = True
                with self.store.transaction():
                    self.store.put("settings", "device", item)
            self.last_scan = monotonic()
        return {
            "interfaces": count,
            "searched": searched,
            "discovered": len(found),
            "devices": [asdict(device) for device in found.values()],
        }

    def budget(self, *, writes: int = 0, reads: int = 0) -> float:
        now = monotonic()
        while self.calls and now - self.calls[0] >= 60:
            self.calls.popleft()
        if (writes and len(self.calls) + writes > 44) or len(self.calls) + writes + reads > 54:
            raise RateLimit
        return now

    async def rate(self, write: bool = False) -> None:
        self.calls.append(self.budget(writes=int(write), reads=int(not write)))

    async def connect(self) -> None:
        if self.bulb:
            return
        device = self.known()
        if not self.identified or monotonic() < self.next_connect:
            raise OSError("המנורה אינה זמינה")
        self.bulb = self.transport.AsyncBulb(device["ip"], port=lan.PORT, auto_on=False)
        async with asyncio.timeout(lan.OP_TIMEOUT):
            await self.bulb.async_listen(self.push)

    async def refresh(self, *, external: bool = True) -> Json:
        await self.rate()
        await self.connect()
        previous = self.state
        was_online = self.online
        self.state = normalized(await self.transport.read(self.bulb))
        self.online = True
        if external and any(self.state[key] != previous[key] for key in self.state.keys() & previous.keys()):
            self.override(self.known()["id"])
        now = time()
        if previous != self.state or not was_online or self.seen is None or now - self.seen >= 30:
            self.seen = now
            with self.store.transaction():
                self.store.put("settings", "last_state", {"seen": self.seen, "state": self.state})
            self.changed()
        return self.state

    async def lost(self) -> None:
        self.online = False
        self.identified = False
        self.next_connect = monotonic() + 3
        await self.close()
        self.changed()

    async def loop(self, beat: Callable[[], None] = no_beat) -> None:
        try:
            while True:
                self.wake.clear()
                if monotonic() - self.last_scan > (120 if self.online else 15):
                    await self.identify()
                async with self.gate:
                    if self.device:
                        try:
                            await self.refresh()
                        except RateLimit:
                            pass
                        except lan.ERRORS:
                            await self.lost()
                beat()
                with suppress(TimeoutError):
                    async with asyncio.timeout(12 if self.online else 5):
                        await self.wake.wait()
                    await asyncio.sleep(0.18)
        finally:
            await self.close()

    async def send(self, method: str, parameters: list[Any]) -> None:
        await self.rate(write=True)
        if await self.transport.command(self.bulb, method, parameters) != ["ok"]:
            raise ValueError("המנורה לא אישרה את הפקודה")

    async def command(
        self,
        device: str,
        action: Json,
        guard: Guard | None = None,
        *,
        report: Report | None = None,
        external: bool = True,
    ) -> str:
        if not self.device or device != self.device["id"]:
            return "offline"
        async with self.gate:
            if guard and not guard():
                return "canceled"
            self.pending = True
            self.changed()
            try:
                return await self.apply(action, guard, report=report, external=external)
            except RateLimit:
                return "busy"
            finally:
                self.pending = False
                self.changed()

    async def apply(
        self, action: Json, guard: Guard | None, *, report: Report | None = None, external: bool = True
    ) -> str:
        resolved = self.resolve_action(action)
        if resolved is None:
            return "unsupported"
        try:
            action = Action(**resolved).model_dump(exclude_none=True)
        except ValueError:
            return "unsupported"
        attempt = CommandAttempt()
        interrupted = False
        try:
            before = await self.refresh(external=external)
            if guard and not guard():
                return "canceled"
            duration = action.get("transition_ms", 0)
            checked = {key for key, value in action.items() if equal({key: value}, before)}
            plan, expected = commands_for(action, before)
            if any(method not in self.known()["commands"] for method, _, _ in plan):
                return "unsupported"
            self.budget(writes=len(plan), reads=int(bool(plan)))
            for method, params, fields in plan:
                if guard and not guard():
                    if not attempt.writes:
                        return "canceled"
                    interrupted = True
                    break
                checked.update(fields)
                await attempt.send(functools.partial(self.send, method, params))
            if attempt.writes:
                await asyncio.sleep(max(0.12, duration / 1000 + 0.08))
            current = await self.refresh(external=False) if attempt.writes else before
            if report:
                report(lambda fields: fields.keys() <= checked and equal(fields, current))
            if (not interrupted or action.keys() <= checked) and equal(expected, current):
                attempt.verify()
                return attempt.finish()
            partial = interrupted or any(
                before.get(key) != current.get(key) for key in expected if key != "transition_ms"
            )
            return attempt.finish(uncertain="partial" if partial else "unverified")
        except Refused as refusal:
            return str(refusal)
        except RateLimit:
            return attempt.finish(uncertain="partial") if attempt.writes else "busy"
        except lan.ERRORS:
            if attempt.writes:
                try:
                    await asyncio.sleep(max(0.12, duration / 1000 + 0.08))
                    current = await self.refresh(external=False)
                except (*lan.ERRORS, RateLimit):
                    await self.lost()
                    return attempt.finish()
                if report:
                    report(lambda fields: fields.keys() <= checked and equal(fields, current))
                if action.keys() <= checked and equal(expected, current):
                    attempt.verify()
                    return attempt.finish()
                partial = any(
                    equal({key: value}, current) and before.get(key) != current.get(key)
                    for key, value in expected.items()
                    if key != "transition_ms"
                )
                return attempt.finish(uncertain="partial" if partial else "unverified")
            await self.lost()
            return "offline"

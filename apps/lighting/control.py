import asyncio
import functools
import json
from collections import deque
from contextlib import suppress
from dataclasses import asdict
from datetime import datetime, time as WallClock
from time import monotonic, time
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, model_validator

import lan
from local_home.command_state import CommandAttempt, recovered_receipts
from local_home.scheduler import event_time, wall_time
from local_home.storage import SQLiteStore

OFF = {"main_power": False, "ambient_power": False}
ON = {"main_power": True, "ambient_power": True}
WIRE = {
    "main_brightness": ("set_bright", "bright", "main"),
    "main_kelvin": ("set_ct_abx", "ct", "main"),
    "ambient_brightness": ("bg_set_bright", "bg_bright", "ambient"),
    "ambient_kelvin": ("bg_set_ct_abx", "bg_ct", "ambient"),
    "ambient_rgb": ("bg_set_rgb", "bg_rgb", "ambient"),
    "ambient_hue": ("bg_set_hsv", "bg_hue", "ambient"),
}
TITLES = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Action(Model):
    main_power: StrictBool | None = None
    main_night: StrictBool | None = None
    main_brightness: Annotated[StrictInt, Field(ge=1, le=100)] | None = None
    main_kelvin: Annotated[StrictInt, Field(ge=2700, le=6500)] | None = None
    ambient_power: StrictBool | None = None
    ambient_brightness: Annotated[StrictInt, Field(ge=1, le=100)] | None = None
    ambient_kelvin: Annotated[StrictInt, Field(ge=2700, le=6500)] | None = None
    ambient_rgb: Annotated[StrictInt, Field(ge=1, le=16777215)] | None = None
    ambient_hue: Annotated[StrictInt, Field(ge=0, le=359)] | None = None
    ambient_saturation: Annotated[StrictInt, Field(ge=0, le=100)] | None = None
    transition_ms: Annotated[StrictInt, Field(ge=0, le=10000)] | None = None

    @model_validator(mode="after")
    def validate_settings(self):
        values = self.model_dump(exclude_none=True, exclude={"transition_ms"})
        if not values:
            raise ValueError("יש לבחור פעולת תאורה")
        if (self.ambient_hue is None) != (self.ambient_saturation is None):
            raise ValueError("גוון ורוויה נדרשים יחד")
        if sum(value is not None for value in (self.ambient_kelvin, self.ambient_rgb, self.ambient_hue)) > 1:
            raise ValueError("יש לבחור מצב צבע אחד להילה")
        if self.main_night is True and self.main_kelvin is not None:
            raise ValueError("טמפרטורת צבע זמינה במצב יום")
        for channel in ("main", "ambient"):
            if values.get(f"{channel}_power") is False and any(
                key.startswith(channel + "_") and key != f"{channel}_power" for key in values
            ):
                raise ValueError("הגדרות האור נשלחות כאשר הערוץ פעיל")
        return self


class Profile(Model):
    name: TITLES
    action: Action
    icon: Literal["sun", "moon", "work", "color"] = "sun"
    favorite: StrictBool = False


class Schedule(Model):
    name: TITLES
    kind: Literal["once", "weekly", "range"]
    action: Action | None = None
    profile: str | None = Field(default=None, max_length=36)
    at: datetime | None = None
    time: WallClock | None = None
    end: WallClock | None = None
    days: list[Annotated[StrictInt, Field(ge=0, le=6)]] = Field(default_factory=list, max_length=7)
    enabled: StrictBool = True
    paused_until: datetime | None = None

    @model_validator(mode="after")
    def validate_time(self):
        if (self.action is None) == (self.profile is None):
            raise ValueError("יש לבחור פעולה או פרופיל")
        if self.kind == "once":
            if not self.at or event_time(self.at) is None:
                raise ValueError("יש להזין מועד תקף")
        else:
            clocks = (self.time, self.end) if self.kind == "range" else (self.time,)
            if not self.days or any(t is None or t.tzinfo or t.second or t.microsecond for t in clocks):
                raise ValueError("יש לבחור ימים ושעה תקפה")
            if self.kind == "range" and self.time == self.end:
                raise ValueError("יש לבחור שעות התחלה וסיום שונות")
        if self.paused_until is not None and wall_time(self.paused_until) is None:
            raise ValueError("מועד סיום ההשהיה אינו קיים בשעון ישראל")
        return self


def present(action):
    """An action names only the settings it changes; the page refuses a setting without a value."""
    return action and {key: value for key, value in action.items() if value is not None}


def schedule_definition(form, device_id):
    spec = form.model_dump(mode="json")
    spec["action"] = present(spec["action"])
    action = {"profile": form.profile} if form.profile else dict(spec["action"])
    return {**spec, "action": action, "devices": [device_id], "form": spec, "end_action": OFF}


def schedule_record(form, device_id):
    return {**schedule_definition(form, device_id), "cursor": time(), "revision": str(uuid4()), "skip": None}


def is_shutdown(action):
    return action.keys() <= OFF.keys() | {"transition_ms"} and all(
        action.get(key) is value for key, value in OFF.items()
    )


def actions_conflict(first, second):
    if "profile" in first or "profile" in second:
        return first != second
    try:
        if any(key in second and second[key] != value for key, value in first.items()):
            return True
        Action(**(first | second))
        return False
    except ValueError:
        return True


def normalized(state):
    fields = {
        "main_power": state.get("main_power", state.get("power") if "bg_power" not in state else None),
        "ambient_power": state.get("bg_power"),
        "main_night": state.get("active_mode"),
        "ambient_saturation": state.get("bg_sat"),
        **{key: state.get(prop) for key, (_, prop, _) in WIRE.items()},
    }
    result = {key: value == "on" for key, value in fields.items() if key.endswith("power") and value in {"on", "off"}}
    result.update(
        {
            key: int(value)
            for key, value in fields.items()
            if not key.endswith("power") and value is not None and value.isdecimal()
        }
    )
    if "main_night" in result:
        result["main_night"] = result["main_night"] == 1
        if result["main_night"] and state.get("nl_br", "").isdecimal():
            result["main_brightness"] = int(state["nl_br"])
    if state.get("bg_lmode", "").isdecimal():
        result["ambient_mode"] = int(state["bg_lmode"])
    return result


def capture(state):
    result = {key: value for key, value in state.items() if key.endswith("_power")}
    if result.get("main_power"):
        result.update({key: state[key] for key in ("main_brightness", "main_night", "main_kelvin") if key in state})
        if result.get("main_night"):
            result.pop("main_kelvin", None)
    if result.get("ambient_power"):
        color = {1: ("ambient_rgb",), 2: ("ambient_kelvin",), 3: ("ambient_hue", "ambient_saturation")}
        result.update(
            {
                key: state[key]
                for key in ("ambient_brightness", *color.get(state.get("ambient_mode"), ()))
                if key in state
            }
        )
    return Action(**result).model_dump(exclude_none=True)


def equal(action, state):
    for key, mode in (("ambient_rgb", 1), ("ambient_kelvin", 2), ("ambient_hue", 3), ("ambient_saturation", 3)):
        if key in action and state.get("ambient_mode") != mode:
            return False
    return all(key == "transition_ms" or state.get(key) == value for key, value in action.items())


class Store(SQLiteStore):
    def __init__(self, path):
        super().__init__(
            path,
            ("CREATE TABLE IF NOT EXISTS records (kind TEXT, id TEXT, data TEXT, PRIMARY KEY(kind,id))",),
            wal=True,
        )

    def all(self, table):
        return {
            identity: json.loads(body)
            for identity, body in self.db.execute("SELECT id,data FROM records WHERE kind=? ORDER BY rowid", (table,))
        }

    def get(self, table, identity):
        row = self.db.execute("SELECT data FROM records WHERE kind=? AND id=?", (table, identity)).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, table, identity, data):
        self.db.execute(
            "INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
            (table, identity, json.dumps(data)),
        )

    def remove(self, table, identity):
        self.db.execute("DELETE FROM records WHERE kind=? AND id=?", (table, identity))

    def record(self, identity, data):
        self.put("history", identity, data)
        self.db.execute(
            "DELETE FROM records WHERE kind='history' "
            "AND json_extract(data,'$.status') != 'sending' AND rowid NOT IN "
            "(SELECT rowid FROM records WHERE kind='history' ORDER BY rowid DESC LIMIT 500)"
        )

    def recover(self):
        with self.transaction():
            for identity, receipt in recovered_receipts(
                self.all("history").items(), sending="sending", uncertain="unknown"
            ):
                self.record(identity, receipt)


class Controller:
    def __init__(self, store, *, transport=lan):
        self.store = store
        self.transport = transport
        self.device = store.get("settings", "device")
        self.state = (store.get("settings", "last_state") or {}).get("state", {})
        self.seen = (store.get("settings", "last_state") or {}).get("seen")
        self.online = False
        self.identified = False
        self.bulb = None
        self.gate = asyncio.Lock()
        self.events = set()
        self.wake = asyncio.Event()
        self.calls: deque[float] = deque()
        self.generations = {}
        self.last_override = {}
        self.last_scan = -float("inf")
        self.next_connect = 0.0
        self.pending = False

    def changed(self):
        for event in self.events:
            event.set()

    def override(self, identity):
        self.generations[identity] = self.generations.get(identity, 0) + 1
        self.last_override[identity] = time()
        return self.generations[identity]

    def push(self, event):
        if any(key in event for key in lan.PROPERTIES):
            self.wake.set()

    def resolve_action(self, action):
        if "profile" not in action:
            return dict(action)
        saved = self.store.get("profiles", action["profile"])
        return saved["action"] if saved else None

    async def close(self):
        if self.bulb is not None:
            bulb, self.bulb = self.bulb, None
            with suppress(*lan.ERRORS):
                async with asyncio.timeout(lan.OP_TIMEOUT):
                    await bulb.async_stop_listening()

    async def identify(self, address=None):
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

    def budget(self, *, writes=0, reads=0):
        now = monotonic()
        while self.calls and now - self.calls[0] >= 60:
            self.calls.popleft()
        if (writes and len(self.calls) + writes > 44) or len(self.calls) + writes + reads > 54:
            raise RateLimit
        return now

    async def rate(self, write=False):
        self.calls.append(self.budget(writes=int(write), reads=int(not write)))

    async def connect(self):
        if self.bulb:
            return
        if not self.device or not self.identified or monotonic() < self.next_connect:
            raise OSError("המנורה אינה זמינה")
        self.bulb = self.transport.AsyncBulb(self.device["ip"], port=lan.PORT, auto_on=False)
        async with asyncio.timeout(lan.OP_TIMEOUT):
            await self.bulb.async_listen(self.push)

    async def refresh(self, *, external=True):
        await self.rate()
        await self.connect()
        previous = self.state
        was_online = self.online
        self.state = normalized(await self.transport.read(self.bulb))
        self.online = True
        if external and any(self.state[key] != previous[key] for key in self.state.keys() & previous.keys()):
            self.override(self.device["id"])
        now = time()
        if previous != self.state or not was_online or self.seen is None or now - self.seen >= 30:
            self.seen = now
            with self.store.transaction():
                self.store.put("settings", "last_state", {"seen": self.seen, "state": self.state})
            self.changed()
        return self.state

    async def lost(self):
        self.online = False
        self.identified = False
        self.next_connect = monotonic() + 3
        await self.close()
        self.changed()

    async def loop(self, beat=lambda: None):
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

    async def send(self, method, parameters):
        await self.rate(write=True)
        if await self.transport.command(self.bulb, method, parameters) != ["ok"]:
            raise ValueError("המנורה לא אישרה את הפקודה")

    async def command(self, device, action, guard=None, *, report=None, external=True):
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

    async def apply(self, action, guard, *, report=None, external=True):
        action = self.resolve_action(action)
        if action is None:
            return "unsupported"
        try:
            action = Action(**action).model_dump(exclude_none=True)
        except ValueError:
            return "unsupported"
        attempt = CommandAttempt()
        interrupted = False
        try:
            before = await self.refresh(external=external)
            if guard and not guard():
                return "canceled"
            commands = set(self.device["commands"])
            duration = action.get("transition_ms", 0)
            effect = ["smooth", max(30, duration)] if duration else ["sudden", 0]
            plan: list[tuple[str, list, set[str]]] = []
            expected = action.copy()
            checked = {key for key, value in action.items() if equal({key: value}, before)}
            for channel, stem in (("main", ""), ("ambient", "bg_")):
                power = channel + "_power"
                implicit = before.get(power)
                if implicit is None and any(key.startswith(channel + "_") for key in action):
                    return "unsupported"
                target = action.get(power, implicit)
                has_settings = any(key.startswith(channel + "_") and key != power for key in action)
                if has_settings and not target:
                    return "channel_off"
                night = action.get("main_night") if channel == "main" else None
                if channel == "main" and "main_kelvin" in action:
                    night = False
                    expected["main_night"] = False
                if has_settings:
                    # A level or color applies to an active channel. The other
                    # channel can follow the lamp's native power linkage.
                    expected[power] = target
                switching = target != implicit or (night is not None and night != before.get("main_night"))
                if switching:
                    mode = [5 if night else 1] if target and night is not None else []
                    fields = {power, "main_night"} if channel == "main" and mode else {power}
                    plan.append((stem + "set_power", ["on" if target else "off", *effect, *mode], fields))
                for key, (method, _, owner) in WIRE.items():
                    if key not in action or owner != channel:
                        continue
                    params = [action[key], action["ambient_saturation"]] if key == "ambient_hue" else [action[key]]
                    value = {key: action[key]}
                    if key == "ambient_hue":
                        value["ambient_saturation"] = params[1]
                    if switching or not equal(value, before):
                        plan.append((method, [*params, *effect], set(value)))
            if any(method not in commands for method, _, _ in plan):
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


class RateLimit(Exception):
    pass

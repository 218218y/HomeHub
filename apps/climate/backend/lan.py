"""GREE/EWPE LAN adapter. Device keys stay in memory."""

import asyncio
import ipaddress
import re
import socket
from collections.abc import Collection
from dataclasses import dataclass
from typing import Self

import psutil

from local_home.contracts import Json
from local_home.private_network import private_address

from .ewpe import protocol

PORT = 7000
FIELDS: dict[str, tuple[str, Collection[int]]] = {
    "power": ("Pow", range(2)),
    "mode": ("Mod", range(5)),
    "temperature": ("SetTem", range(16, 31)),
    "fan": ("WdSpd", range(6)),
    "vertical": ("SwUpDn", range(12)),
    "horizontal": ("SwingLfRig", range(7)),
    "turbo": ("Tur", range(2)),
    "quiet": ("Quiet", (0, 2)),
    "sleep": ("SwhSlp", range(2)),
    "display": ("Lig", range(2)),
    "energy": ("SvSt", range(2)),
    "xfan": ("Blo", range(2)),
    "health": ("Health", range(2)),
    "air": ("Air", range(2)),
    "clean": ("AutoClean", range(2)),
    "ifeel": ("IFeel", range(2)),
    "lock": ("ChildLock", range(2)),
}
SENSORS = {
    "room": "TemSen",
    "outdoor": "OutEnvTem",
    "fault": "FaultDisplay",
    "unit": "TemUn",
    "fraction": "TemRec",
    "sleep_mode": "SlpMod",
    "timer_on": "TmrOn",
    "timer_off": "TmrOff",
    "timer_on_minutes": "TmrOnMinLf",
    "timer_off_minutes": "TmrOffMinLf",
    "compressor": "ComFre",
    "watts": "Power",
}
PROPERTIES = [*(wire for wire, _ in FIELDS.values()), *SENSORS.values()]
ERRORS = (protocol.EwpeError, OSError, ValueError, KeyError, TypeError)


def networks() -> list[dict[str, str]]:
    addresses: list[dict[str, str]] = []
    for name, entries in psutil.net_if_addrs().items():
        for entry in entries:
            if entry.family != socket.AF_INET or not entry.netmask:
                continue
            net = ipaddress.IPv4Interface(f"{entry.address}/{entry.netmask}")
            if net.ip.is_loopback or net.ip.is_link_local or net.network.prefixlen >= 31:
                continue
            addresses.append({"name": name, "ip": entry.address, "broadcast": str(net.network.broadcast_address)})
    return addresses


def local_address(value: str) -> str:
    return private_address(value, "נדרשת כתובת IPv4 פרטית של המזגן", link_local=True)


def identity(reply: Json) -> str:
    mac = str(reply.get("cid") or reply.get("mac") or "").lower()
    if reply.get("t") != "dev" or re.fullmatch(r"[0-9a-f]{12}", mac) is None:
        raise ValueError("התקן GREE לא זוהה")
    return mac


async def discover(selected: str | None = None) -> dict[str, Json]:
    replies = await asyncio.gather(
        *(
            protocol.scan(net["broadcast"], PORT, 1.4, net["ip"])
            for net in networks()
            if not selected or selected == net["ip"]
        ),
        return_exceptions=True,
    )
    devices: dict[str, Json] = {}
    for scan in replies:
        if isinstance(scan, BaseException):
            continue
        for reply in scan:
            try:
                devices[identity(reply)] = reply
            except ValueError:
                continue
    return devices


async def discover_at(host: str) -> tuple[str, Json]:
    address = local_address(host)
    reply, version = await protocol.unicast_scan(address, PORT, 1.5)
    return identity(reply), {**reply, "address": address, "_version": version}


@dataclass
class Session:
    mac: str
    host: str
    version: int
    key: bytes

    @classmethod
    async def connect(cls, mac: str, host: str, version: int) -> Self:
        reply, version, binding = await protocol.scan_then_bind(host, PORT, 1.5, 1.3, version)
        if identity(reply) != mac:
            raise ValueError("כתובת הרשת שייכת להתקן אחר")
        key = binding["key"].encode("ascii")
        if len(key) != 16:
            raise ValueError("מפתח התקן לא תקין")
        return cls(mac, host, version, key)

    async def request(self, payload: Json) -> Json:
        return await protocol.send_request(self.host, PORT, self.key, {"mac": self.mac, **payload}, 1.25, self.version)

    async def read(self) -> Json:
        reply = await self.request({"t": "status", "cols": PROPERTIES})
        if reply.get("t") != "dat" or not isinstance(reply.get("cols"), list) or not isinstance(reply.get("dat"), list):
            raise protocol.EwpeProtocolError("תשובת מצב לא תקינה")
        fields = {
            key: value
            for key, value in zip(reply["cols"], reply["dat"], strict=False)
            if isinstance(key, str) and type(value) in (int, str)
        }
        if not all(type(fields.get(key)) is int for key in ("Pow", "Mod", "SetTem")):
            raise protocol.EwpeProtocolError("תשובת מצב חסרה")
        return fields

    async def write(self, desired: Json) -> None:
        protocol.parse_cmd_reply(await self.request({"t": "cmd", "opt": list(desired), "p": list(desired.values())}))


def normalized(fields: Json) -> Json:
    state = {key: fields[wire] for key, (wire, _) in FIELDS.items() if type(fields.get(wire)) is int}
    for key, wire in SENSORS.items():
        value = fields.get(wire)
        if key in ("room", "outdoor"):
            if type(value) is int and 0 < value < 125:
                state[key] = value - 40
        elif value is not None:
            state[key] = value
    if state.get("unit") == 1:
        state["fahrenheit"] = True
    return state

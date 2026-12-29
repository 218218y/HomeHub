"""Discovery and compatibility checks for the Yeelight LAN protocol."""

import asyncio
import ipaddress
import re
import socket
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict, dataclass
from time import monotonic
from typing import Any

import psutil
from yeelight import BulbException
from yeelight.aio import AsyncBulb as _AsyncBulb

import hardware_scope
from local_home.contracts import Json
from local_home.private_network import private_address

PORT = 55443
GROUP = "239.255.255.250"
SEARCH_PORT = 1982
SEARCH = (
    f'M-SEARCH * HTTP/1.1\r\nHOST: {GROUP}:{SEARCH_PORT}\r\nMAN: "ssdp:discover"\r\nST: wifi_bulb\r\n\r\n'
).encode("ascii")
PROPERTIES = (
    "power",
    "main_power",
    "bright",
    "ct",
    "color_mode",
    "rgb",
    "hue",
    "sat",
    "flowing",
    "delayoff",
    "name",
    "bg_power",
    "bg_bright",
    "bg_ct",
    "bg_lmode",
    "bg_rgb",
    "bg_hue",
    "bg_sat",
    "bg_flowing",
    "nl_br",
    "active_mode",
)
ERRORS = (OSError, BulbException, ValueError)
OP_TIMEOUT = 2.5
DEVICE_ID = re.compile(r"0x[0-9a-f]{1,32}")


@dataclass(frozen=True)
class Device:
    id: str
    ip: str
    model: str
    firmware: str
    name: str
    commands: tuple[str, ...]


def local_ipv4(value: str) -> str:
    return private_address(value, "יש להזין כתובת IPv4 פרטית של המנורה")


def interfaces() -> dict[str, str]:
    if hardware_scope.TEST_SCOPE is not None:
        return {}
    stats = psutil.net_if_stats()
    found = {}
    for name, entries in psutil.net_if_addrs().items():
        if name in stats and not stats[name].isup:
            continue
        for entry in entries:
            if entry.family != socket.AF_INET or not entry.netmask:
                continue
            try:
                network = ipaddress.IPv4Interface(f"{local_ipv4(entry.address)}/{entry.netmask}")
            except ValueError:
                continue
            if network.network.prefixlen < 31:
                found[entry.address] = str(network.network.broadcast_address)
    return found


def parse_discovery(payload: bytes, source: str) -> Device | None:
    lines = payload.decode("utf-8", errors="replace").splitlines()
    if not lines or lines[0].strip() != "HTTP/1.1 200 OK":
        return None
    headers = {}
    for line in lines[1:]:
        key, separator, value = line.partition(":")
        if separator:
            headers[key.strip().lower()] = value.strip()
    identity = headers.get("id", "").lower()
    if headers.get("location") != f"yeelight://{source}:{PORT}" or not DEVICE_ID.fullmatch(identity):
        return None
    return Device(
        identity,
        local_ipv4(source),
        headers.get("model", "")[:100],
        headers.get("fw_ver", "")[:30],
        headers.get("name", "")[:120],
        tuple(sorted(set(headers.get("support", "").split()))),
    )


async def search(
    ip: str, destinations: Sequence[str], duration: float, address: str | None = None
) -> dict[str, Device]:
    hardware_scope.require_physical_transport()
    loop = asyncio.get_running_loop()
    devices: dict[str, Device] = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP) as sock:
        sock.bind((ip, 0))
        sock.setblocking(False)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(ip))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        failed = 0
        for target in destinations:
            try:
                await loop.sock_sendto(sock, SEARCH, (target, SEARCH_PORT))
            except OSError:
                failed += 1
        if failed == len(destinations):
            raise OSError("Yeelight discovery could not send on this interface")
        try:
            async with asyncio.timeout(duration):
                while len(devices) < 32:
                    payload, (source, _) = await loop.sock_recvfrom(sock, 8192)
                    if address is not None and source != address:
                        continue
                    with suppress(ValueError):
                        device = parse_discovery(payload, source)
                        if device:
                            devices[device.id] = device
        except TimeoutError:
            pass
    return devices


async def discover(address: str | None = None) -> tuple[dict[str, Device], int, int]:
    if address is not None:
        address = local_ipv4(address)
    if hardware_scope.TEST_SCOPE is not None:
        return {}, 0, 0
    networks = interfaces()
    results = await asyncio.gather(
        *(
            # Some lamps answer the standard discovery destinations only. A targeted
            # probe still accepts replies solely from the requested address.
            search(ip, (address, GROUP, broadcast) if address else (GROUP, broadcast), 1.3 if address else 2.5, address)
            for ip, broadcast in networks.items()
        ),
        return_exceptions=True,
    )
    devices: dict[str, Device] = {}
    for result in results:
        if isinstance(result, dict):
            devices.update({key: device for key, device in result.items() if not address or device.ip == address})
    return devices, len(networks), sum(isinstance(result, dict) for result in results)


def AsyncBulb(address: str, *, port: int, auto_on: bool) -> Any:
    hardware_scope.require_physical_transport()
    return _AsyncBulb(address, port=port, auto_on=auto_on)


@asynccontextmanager
async def connection(address: str, notifications: Callable[[Json], None] | None = None) -> AsyncIterator[Any]:
    bulb = AsyncBulb(address, port=PORT, auto_on=False)
    try:
        async with asyncio.timeout(OP_TIMEOUT):
            await bulb.async_listen(notifications or (lambda _event: None))
        yield bulb
    finally:
        with suppress(*ERRORS):
            async with asyncio.timeout(OP_TIMEOUT):
                await bulb.async_stop_listening()


async def command(bulb: Any, method: str, params: list[Any]) -> list[Any]:
    async with asyncio.timeout(OP_TIMEOUT):
        response = await bulb.async_send_command(method, params)
    values = response.get("result")
    if not isinstance(values, list):
        raise ValueError("תשובת Yeelight אינה תקינה")
    return values


async def read(bulb: Any) -> Json:
    values = await command(bulb, "get_prop", list(PROPERTIES))
    if len(values) != len(PROPERTIES):
        raise ValueError("תשובת מצב חלקית")
    state = {
        key: str(value)[:160]
        for key, value in zip(PROPERTIES, values, strict=True)
        if type(value) in (str, int) and value != ""
    }
    if not any(state.get(key) in {"on", "off"} for key in ("power", "bg_power")):
        raise ValueError("לא התקבל מצב הפעלה של מנורה")
    return state


async def probe(address: str, device: Device | None = None) -> Json:
    started = monotonic()
    info: Json = (
        {**asdict(device), "identity_confirmed": True}
        if device
        else {
            "id": None,
            "ip": address,
            "model": None,
            "firmware": None,
            "name": "",
            "commands": None,
            "identity_confirmed": False,
        }
    )
    try:
        async with connection(address) as bulb:
            state = await read(bulb)
            info.update(
                lan="verified",
                state=state,
                name=state.get("name") or info["name"],
                read_ms=round((monotonic() - started) * 1000),
            )
            if device and "cron_get" in device.commands:
                try:
                    info["device_off_timer"] = await command(bulb, "cron_get", [0])
                except ERRORS:
                    info["device_off_timer"] = None
    except ERRORS as error:
        info.update(lan="unverified", detail=str(error)[:240] or type(error).__name__)
    return info


def require_discovered_device(devices: Mapping[str, Device], address: str | None, expected_id: str) -> Device:
    device = devices.get(expected_id)
    if len(devices) != 1 or device is None or device.ip != address:
        raise ValueError("The requested Yeelight identity was not uniquely confirmed at the supplied address.")
    return device


async def diagnose(address: str | None = None, *, expected_id: str | None = None) -> Json:
    if expected_id is not None:
        expected_id = expected_id.lower()
        if not address or not DEVICE_ID.fullmatch(expected_id):
            raise ValueError("Expected one private IPv4 address and one Yeelight device ID.")
        address = local_ipv4(address)
    devices, interface_count, working_interfaces = await discover(address)
    found = list(devices.values())
    if expected_id is not None:
        device = require_discovered_device(devices, address, expected_id)
        checked = [await probe(device.ip, device)]
        if checked[0]["lan"] != "verified":
            raise OSError("The expected Yeelight responded to discovery but did not return a verified state.")
    elif address and not found:
        checked = [await probe(address)]
    else:
        checked = await asyncio.gather(*(probe(device.ip, device) for device in found[:8]))
    return {
        "interfaces": interface_count,
        "searched": working_interfaces,
        "discovered": len(found),
        "address": address,
        "devices": checked,
    }


async def observe(address: str, expected: str) -> Json:
    report = await diagnose(address, expected_id=expected)
    (device,) = report["devices"]
    return {"vendorRef": device["id"], "capabilities": list(device["commands"])}


async def test_brightness(device: Device) -> dict[str, Json]:
    """Opt-in test. Make a small reversible change on each lit channel."""
    results: dict[str, Json] = {}
    async with connection(device.ip) as bulb:
        for prefix in ("", "bg_"):
            method = prefix + "set_bright"
            field = prefix + "bright"
            before = await read(bulb)
            raw = before.get(field, "")
            if (
                method not in device.commands
                or before.get(prefix + "power") != "on"
                or before.get(prefix + "flowing") != "0"
                or (not prefix and before.get("active_mode") == "1")
                or not re.fullmatch(r"[0-9]{1,3}", raw)
                or not 1 <= int(raw) <= 100
            ):
                results[prefix or "main"] = {"status": "skipped", "reason": "unsupported_or_not_in_steady_on_state"}
                continue
            previous = int(raw)
            requested = previous + 5 if previous <= 95 else previous - 5
            expected = {**before, field: str(requested)}
            observed = None
            error = None
            restored = False
            try:
                if await command(bulb, method, [requested, "sudden", 0]) != ["ok"]:
                    raise ValueError("המנורה לא אישרה את שינוי העוצמה")
                observed = await read(bulb)
            except ERRORS as problem:
                error = str(problem)
            finally:
                try:
                    current = await read(bulb)
                    if current == expected:
                        await command(bulb, method, [previous, "sudden", 0])
                        restored = await read(bulb) == before
                    else:
                        restored = current == before
                except ERRORS as problem:
                    error = error or str(problem)
            results[prefix or "main"] = {
                "observed": observed,
                "before": before,
                "target_brightness": requested,
                "channel_isolation_verified": observed == expected,
                "original_state_verified": restored,
                "error": error,
            }
            if not restored:
                break
    return results

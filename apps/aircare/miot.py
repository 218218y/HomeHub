"""Local, token-authenticated miIO transport and Xiaomi Purifier 4 capability profiles."""

import hmac
import ipaddress
import json
import math
import secrets
import socket
import struct
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from hashlib import md5
from time import monotonic
from typing import Any, Self

from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from local_home.contracts import Json
from local_home.private_network import private_address

MODELS = frozenset({"zhimi.airp.mb5", "zhimi.airp.mb5a"})
HEADER = struct.Struct("!HHIII")
HELLO = b"\x21\x31\x00\x20" + b"\xff" * 28
# UDP over Wi-Fi loses packets. A question is asked again within its own timeout; a write never is.
QUESTION_SENDS = 3


class ConnectionFailure(Exception):
    pass


class IdentityMismatch(ConnectionFailure):
    pass


class UnsupportedModel(ConnectionFailure):
    pass


def local_address(value: str) -> str:
    return private_address(value, "Expected a private IPv4 address")


def exchange[T](
    sock: socket.socket,
    timeout: float,
    packet: Callable[[], bytes],
    identify: Callable[[bytes], T | None],
    *,
    sends: int = 1,
) -> T:
    """The first matching reply. `packet` makes each of the `sends`, which share the timeout evenly."""
    started = monotonic()
    try:
        for count in range(1, sends + 1):
            sock.send(packet())
            expires = started + timeout * count / sends
            while (remaining := expires - monotonic()) > 0:
                sock.settimeout(remaining)
                try:
                    received = sock.recv(4097)
                except TimeoutError:
                    break
                reply = identify(received)
                if reply is not None:
                    return reply
    except OSError:
        pass
    raise ConnectionFailure()


def hello(packet: bytes) -> tuple[int, int] | None:
    if len(packet) != 32:
        return None
    magic, size, _, identity, stamp = HEADER.unpack_from(packet)
    return (identity, stamp) if magic == 0x2131 and size == 32 and 0 < identity < 0xFFFFFFFF else None


def locate(last_ip: str, identity: str, *, port: int = 54321, timeout: float = 1.5) -> list[str]:
    """Addresses in the last known /24 whose hello reports this device ID.

    A hello reply is not authenticated. Verify the device token at an address
    before trusting it.
    """
    network = ipaddress.ip_network(local_address(last_ip) + "/24", strict=False)
    found: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            for host in network.hosts():
                try:
                    sock.sendto(HELLO, (str(host), port))
                except OSError:
                    pass
            expires = monotonic() + timeout
            while (remaining := expires - monotonic()) > 0:
                sock.settimeout(remaining)
                try:
                    packet, (address, source) = sock.recvfrom(4097)
                except ConnectionResetError:
                    continue  # Windows reports an earlier unreachable probe here.
                reply = hello(packet)
                if (
                    reply
                    and f"{reply[0]:08x}" == identity
                    and source == port
                    and address not in found
                    and ipaddress.IPv4Address(address) in network
                ):
                    found.append(address)
    except OSError:
        pass  # Includes the receive timeout.
    return found


def probe_identity(ip: str) -> str | None:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect((local_address(ip), 54321))
            identity, _ = exchange(sock, 0.8, lambda: HELLO, hello)
            return f"{identity:08x}"
    except (ConnectionFailure, OSError):
        return None


@dataclass(frozen=True)
class Property:
    siid: int
    piid: int
    kind: type
    choices: tuple[int, ...] = ()
    bounds: tuple[()] | tuple[int, int] = ()
    writable: bool = False

    def valid(self, value: Any) -> bool:
        if self.kind is float:
            if type(value) not in (int, float) or not math.isfinite(value):
                return False
        elif type(value) is not self.kind:
            return False
        return (not self.choices or value in self.choices) and (
            not self.bounds or self.bounds[0] <= value <= self.bounds[1]
        )


# Both released Xiaomi MIoT profiles expose these same addresses. Firmware must
# confirm reads separately, and acknowledgment is never treated as readback.
FIELDS = {
    "power": Property(2, 1, bool, writable=True),
    "mode": Property(2, 4, int, (0, 1, 2, 3), writable=True),
    "fanLevel": Property(2, 5, int, (1, 2, 3), writable=True),
    "anion": Property(2, 6, bool, writable=True),
    "pm25": Property(3, 4, float, bounds=(0, 1000)),
    "temperature": Property(3, 7, float, bounds=(-30, 100)),
    "humidity": Property(3, 1, int, bounds=(0, 100)),
    "filterRemaining": Property(4, 1, int, bounds=(0, 100)),
    "filterHours": Property(4, 3, int, bounds=(0, 65000)),
    "filterDays": Property(4, 4, int, bounds=(0, 1000)),
    "motorRpm": Property(9, 1, int, bounds=(0, 65535)),
    "targetRpm": Property(9, 4, int, bounds=(0, 2000)),
    "favoriteLevel": Property(9, 5, int, bounds=(0, 11), writable=True),
    "favoriteSpeed": Property(9, 2, int, bounds=(200, 2300), writable=True),
    "manualLevel": Property(9, 9, int, (1, 2, 3), writable=True),
    "sound": Property(6, 1, bool, writable=True),
    "childLock": Property(8, 1, bool, writable=True),
    "brightness": Property(13, 2, int, (0, 1, 2), writable=True),
    "temperatureUnit": Property(14, 1, int, (1, 2), writable=True),
    "fault": Property(2, 2, int, bounds=(0, 255)),
    "filterDoor": Property(9, 6, bool),
    "averageAqi": Property(11, 2, int, bounds=(0, 600)),
    "aqiState": Property(11, 3, int, bounds=(0, 5)),
    "rebootCause": Property(9, 8, int, (0, 1, 2, 3)),
    "busErrors": Property(9, 11, int, bounds=(0, 65535)),
    "purifyVolume": Property(11, 1, int, bounds=(0, 2147483600)),
}


def digest(value: bytes) -> bytes:
    # MD5 and AES-CBC are specified by the device wire protocol.
    return md5(value).digest()


class Wire:
    def __init__(self, token: bytes) -> None:
        if len(token) != 16:
            raise ValueError("Invalid token size")
        self.token = token
        key = digest(token)
        self.cipher = Cipher(algorithms.AES(key), modes.CBC(digest(key + token)))

    def encode(self, device: int, stamp: int, payload: Json) -> bytes:
        clear = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
        padder = padding.PKCS7(128).padder()
        encryptor = self.cipher.encryptor()
        body = encryptor.update(padder.update(clear) + padder.finalize()) + encryptor.finalize()
        head = HEADER.pack(0x2131, 32 + len(body), 0, device, stamp & 0xFFFFFFFF)
        return head + digest(head + self.token + body) + body

    def decode(self, packet: bytes, device: int) -> Json | None:
        if len(packet) <= 32 or len(packet) > 4096 or (len(packet) - 32) % 16:
            return None
        magic, length, _, reported, _ = HEADER.unpack_from(packet)
        body = packet[32:]
        if (
            magic != 0x2131
            or length != len(packet)
            or reported != device
            or not hmac.compare_digest(packet[16:32], digest(packet[:16] + self.token + body))
        ):
            return None
        try:
            decryptor = self.cipher.decryptor()
            unpadder = padding.PKCS7(128).unpadder()
            data = unpadder.update(decryptor.update(body) + decryptor.finalize()) + unpadder.finalize()
            message = json.loads(data.rstrip(b"\0"))
        except (ValueError, UnicodeError):
            return None
        return message if isinstance(message, dict) else None


class Session:
    def __init__(
        self, ip: str, token: bytes, expected: str | None = None, *, port: int = 54321, timeout: float = 1.8
    ) -> None:
        self.ip = local_address(ip)
        self.wire = Wire(token)
        self.port, self.timeout, self.expected = port, timeout, expected
        self.sequence = secrets.randbelow(900000) + 10000

    def __enter__(self) -> Self:
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.sock.connect((self.ip, self.port))
            self.device, self.stamp = exchange(self.sock, self.timeout, lambda: HELLO, hello, sends=QUESTION_SENDS)
            self.synced = monotonic()
            if self.expected is not None and f"{self.device:08x}" != self.expected:
                raise IdentityMismatch()
        except (ConnectionFailure, OSError) as error:
            self.sock.close()
            if isinstance(error, ConnectionFailure):
                raise
            raise ConnectionFailure() from None
        return self

    def __exit__(self, *_: object) -> None:
        self.sock.close()

    def request(self, method: str, params: list[Json]) -> Any:
        first = self.sequence + 1

        def frame() -> bytes:
            # Each send has its own number, because a device may ignore one that it has already seen.
            self.sequence += 1
            request = {"id": self.sequence, "method": method, "params": params}
            return self.wire.encode(self.device, self.stamp + int(monotonic() - self.synced), request)

        def matching(packet: bytes) -> Json | None:
            response = self.wire.decode(packet, self.device)
            number = response.get("id") if response else None
            return response if type(number) is int and first <= number <= self.sequence else None

        sends = 1 if method == "set_properties" else QUESTION_SENDS
        return exchange(self.sock, self.timeout, frame, matching, sends=sends).get("result")

    @staticmethod
    def address(name: str) -> Json:
        prop = FIELDS[name]
        return {"did": name, "siid": prop.siid, "piid": prop.piid}

    @staticmethod
    def matching(result: Any, name: str) -> Json:
        prop = FIELDS[name]
        rows = (
            [
                item
                for item in result
                if isinstance(item, dict) and item.get("siid") == prop.siid and item.get("piid") == prop.piid
            ]
            if isinstance(result, list)
            else []
        )
        return rows[0] if len(rows) == 1 else {}

    def identify(self) -> tuple[str, str]:
        info = self.request("miIO.info", [])
        if not isinstance(info, dict) or not isinstance(info.get("model"), str):
            raise ConnectionFailure()
        if info["model"] not in MODELS:
            raise UnsupportedModel()
        return f"{self.device:08x}", info["model"]

    def read(self, names: Sequence[str]) -> Json:
        result = self.request("get_properties", [self.address(name) for name in names])
        output = {}
        for name in names:
            item = self.matching(result, name)
            if type(item.get("code")) is int and item["code"] == 0 and FIELDS[name].valid(item.get("value")):
                output[name] = item["value"]
        return output

    def write(self, name: str, value: object) -> int | None:
        result = self.request("set_properties", [{**self.address(name), "value": value}])
        code = self.matching(result, name).get("code")
        return code if type(code) is int else None

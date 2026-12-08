"""Single-connection Yeelight power transport for a guarded dispatch."""

import asyncio
import json
from contextlib import asynccontextmanager, suppress

import lan
from hardware_scope import require_physical_transport


class _PermitExpired(Exception):
    pass


class PowerWire:
    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.request_id = 0
        self.attempted = False

    async def _exchange(self, method, params, guard=None):
        self.request_id += 1
        request_id = self.request_id
        frame = (json.dumps({"id": request_id, "method": method, "params": params},
                            separators=(",", ":")) + "\r\n").encode("ascii")
        async with asyncio.timeout(lan.OP_TIMEOUT):
            if self.writer.is_closing():
                raise OSError("The verified Lighting connection is closed.")
            if guard is not None and not guard():
                raise _PermitExpired()
            self.writer.write(frame)
            await self.writer.drain()
            for _ in range(16):
                reply = json.loads(await self.reader.readuntil(b"\r\n"))
                if not isinstance(reply, dict):
                    raise ValueError("Invalid Lighting response.")
                if reply.get("id") == request_id:
                    if type(reply["id"]) is not int or "error" in reply:
                        raise ValueError("Lighting rejected the request.")
                    return reply
        raise ValueError("No matching Lighting response.")

    async def async_send_command(self, method, params):
        if method != "get_prop":
            raise ValueError("Only property reads use this interface.")
        return await self._exchange(method, params)

    async def read_main_power(self):
        state = await lan.read(self)
        value = state.get("main_power", state.get("power") if "bg_power" not in state else None)
        if value not in {"on", "off"}:
            raise ValueError("The main channel did not report its power state.")
        return value == "on"

    async def set_main_power(self, power, guard):
        if self.attempted or type(power) is not bool or not callable(guard):
            raise ValueError("Lighting power can be attempted once per verified connection.")
        self.attempted = True
        try:
            reply = await self._exchange("set_power", ["on" if power else "off", "sudden", 0], guard)
            if reply.get("result") != ["ok"]:
                raise ValueError("Lighting did not acknowledge the request.")
        except _PermitExpired:
            return None
        except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            # The write may have reached the lamp. Read on the same socket without resending.
            pass
        try:
            return await self.read_main_power()
        except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            return None


@asynccontextmanager
async def verified_power_connection(address, expected, ownership=None):
    address = lan.local_ipv4(address)
    if not lan.DEVICE_ID.fullmatch(expected):
        raise ValueError("Invalid Lighting device identity.")
    require_physical_transport()

    from hardware_ownership import hold_hardware

    with (hold_hardware() if ownership is None else ownership):
        devices, _, _ = await lan.discover(address)
        device = lan.require_discovered_device(devices, address, expected)
        if not {"get_prop", "set_power"} <= set(device.commands):
            raise ValueError("The device does not advertise the required Lighting commands.")
        async with asyncio.timeout(lan.OP_TIMEOUT):
            reader, writer = await asyncio.open_connection(address, lan.PORT, limit=8192)
        try:
            wire = PowerWire(reader, writer)
            power = await wire.read_main_power()
            yield wire, power
        finally:
            writer.close()
            with suppress(TimeoutError, OSError):
                async with asyncio.timeout(lan.OP_TIMEOUT):
                    await writer.wait_closed()

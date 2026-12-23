"""Keep the Lighting hardware exclusion for an installed coordinator."""

import asyncio
import json
from contextlib import nullcontext
from time import perf_counter

import lan
from coordinated_power import verified_power_connection
from hardware_ownership import hold_hardware
from power_execution import CONNECTION_ERRORS, UUID, PowerProject, matches, object_fields


async def run_request(request):
    body = object_fields(request, "deviceId", "vendorRef", "address", "credentials", "plan")
    if (
        not matches(UUID, body["deviceId"], 36)
        or not matches(lan.DEVICE_ID, body["vendorRef"], 34)
        or not isinstance(body["address"], str)
        or (body["credentials"] is None) != (body["plan"] is None)
    ):
        raise ValueError("Invalid Lighting worker request.")
    project = None if body["credentials"] is None else PowerProject.configured(body["credentials"])
    preflight = perf_counter()
    try:
        async with verified_power_connection(body["address"], body["vendorRef"], nullcontext()) as (wire, power):
            if project is None:
                return {"mainPower": power}
            preflight_ms = round((perf_counter() - preflight) * 1000)
            receipt = await project.execute(wire, body["deviceId"], body["vendorRef"], body["plan"])
            receipt["timingsMs"]["preflight"] = preflight_ms
            return receipt
    finally:
        if project is not None:
            project.close()


def work(source, write):
    with hold_hardware(), asyncio.Runner() as runner:
        write({"state": "ready"})
        while line := source.readline(16 * 1024 + 1):
            if len(line) > 16 * 1024 or not line.endswith(b"\n"):
                raise ValueError("Lighting worker frame exceeded its limit or was interrupted.")
            try:
                response = runner.run(run_request(json.loads(line)))
            except (*CONNECTION_ERRORS, *lan.ERRORS, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
                response = {"state": "unavailable"}
            write(response)

from local_home.contracts import Json

from . import lan


async def observe(address: str, expected: str) -> Json:
    identity, response = await lan.discover_at(address)
    if identity != expected:
        raise ValueError("The Climate device identity did not match")
    session = await lan.Session.connect(expected, response["address"], response["_version"])
    fields = await session.read()
    state = lan.normalized(fields)
    return {
        "vendorRef": identity,
        "capabilities": sorted(
            key for key in lan.FIELDS if key in state and (key != "temperature" or not state.get("fahrenheit"))
        ),
    }

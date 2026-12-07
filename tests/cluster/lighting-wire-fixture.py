"""Connect the real executor to the disposable Auth stack and a simulated wire."""

import asyncio
import http.client
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "apps" / "lighting"))

from coordinated_power import PowerWire
from power_execution import PowerProject


async def main():
    parameters = json.load(sys.stdin)
    authority = urlsplit(parameters["origin"])
    if authority.scheme != "http" or authority.hostname != "127.0.0.1" or not authority.port:
        raise ValueError("Use a disposable loopback authority.")
    project = PowerProject(lambda: http.client.HTTPConnection(authority.hostname, authority.port, timeout=5),
                           parameters["home"], parameters["node"], parameters["key"], parameters["token"])
    reader, writer = await asyncio.open_connection("127.0.0.1", parameters["lampPort"], limit=8192)
    try:
        wire = PowerWire(reader, writer)
        await wire.read_main_power()
        receipt = await project.execute(wire, parameters["device"], parameters["vendorRef"])
        print(receipt["outcome"])
    finally:
        writer.close()
        await writer.wait_closed()


if __name__ == "__main__":
    asyncio.run(main())

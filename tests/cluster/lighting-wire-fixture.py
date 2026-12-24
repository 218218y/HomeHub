"""Connect the real executor to the disposable Auth stack and a simulated wire."""

import asyncio
import http.client
import json
import sys
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "apps/lighting"), str(ROOT / "shared/python/local_home")]

from coordinated_power import PowerWire
from power_execution import PowerProject


class InterruptibleProject(PowerProject):
    stop_at = None

    def _post(self, operation, parameters):
        if (self.stop_at, operation) in {("claim", "begin"), ("finish", "finish")}:
            self._pause()
        result = super()._post(operation, parameters)
        if self.stop_at == "begin" and operation == "begin" and result is not None:
            self._pause()
        return result

    @staticmethod
    def _pause():
        print("paused", flush=True)
        Event().wait()


async def main():
    parameters = json.load(sys.stdin)
    authority = urlsplit(parameters["origin"])
    if authority.scheme != "http" or authority.hostname != "127.0.0.1" or not authority.port:
        raise ValueError("Use a disposable loopback authority.")
    project = InterruptibleProject(
        lambda: http.client.HTTPConnection(authority.hostname, authority.port, timeout=5),
        parameters["home"],
        parameters["node"],
        parameters["key"],
        parameters["token"],
    )
    project.stop_at = parameters.get("stopAt")
    reader, writer = await asyncio.open_connection("127.0.0.1", parameters["lampPort"], limit=8192)
    try:
        wire = PowerWire(reader, writer)
        await wire.read_main_power()
        receipt = await project.execute(wire, parameters["device"], parameters["vendorRef"], parameters["plan"])
        print(receipt["outcome"])
    finally:
        project.close()
        writer.close()
        await writer.wait_closed()


if __name__ == "__main__":
    asyncio.run(main())

import unittest
from unittest.mock import AsyncMock, patch

from backend import device_observation


class DeviceObservationTests(unittest.IsolatedAsyncioTestCase):
    async def test_rediscovered_device_is_read_without_actuation(self):
        identity = "112233445566"
        address = "192.168.0.22"
        session = AsyncMock()
        session.read.return_value = {"Pow": 1, "Mod": 0, "SetTem": 24, "TemUn": 0, "TemSen": 17}
        with (
            patch.object(
                device_observation.lan, "discover_at", return_value=(identity, {"address": address, "_version": 2})
            ),
            patch.object(device_observation.lan.Session, "connect", return_value=session) as connect,
        ):
            result = await device_observation.observe(address, identity)
        connect.assert_awaited_once_with(identity, address, 2)
        session.read.assert_awaited_once()
        session.write.assert_not_awaited()
        self.assertEqual(result, {"vendorRef": identity, "capabilities": ["mode", "power", "temperature"]})

    async def test_replaced_device_is_rejected_before_binding(self):
        with (
            patch.object(device_observation.lan, "discover_at", return_value=("665544332211", {})),
            patch.object(device_observation.lan.Session, "connect") as connect,
        ):
            with self.assertRaisesRegex(ValueError, "identity"):
                await device_observation.observe("192.168.0.22", "112233445566")
        connect.assert_not_awaited()

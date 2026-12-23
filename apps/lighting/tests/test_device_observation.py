import unittest
from unittest.mock import patch

import lan


class DeviceObservationTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_the_expected_freshly_discovered_device_is_read(self):
        address = "192.168.0.22"
        fixture = lan.Device("0x123", address, "fixture", "1.0", "My Lamp", ("set_power", "get_prop"))
        with (
            patch.object(lan, "discover", return_value=({fixture.id: fixture}, 1, 1)),
            patch.object(
                lan,
                "probe",
                return_value={
                    "id": fixture.id,
                    "lan": "verified",
                    "commands": fixture.commands,
                    "ip": address,
                    "state": {"power": "on"},
                },
            ) as probe,
        ):
            result = await lan.observe(address, fixture.id)
            with self.assertRaises(ValueError):
                await lan.observe(address, "0x456")
        probe.assert_awaited_once_with(address, fixture)
        self.assertEqual(result, {"vendorRef": fixture.id, "capabilities": list(fixture.commands)})

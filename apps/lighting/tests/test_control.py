import unittest

from lamp_state import capture, equal, normalized
from models import Action, actions_conflict


class TestLampState(unittest.TestCase):
    def test_aggregate_power_does_not_count_as_main_power(self):
        actual = normalized(
            {
                "power": "on",
                "main_power": "off",
                "bg_power": "on",
                "bg_bright": "32",
                "bg_lmode": "2",
                "bg_ct": "4000",
                "bg_rgb": "16731498",
            }
        )
        self.assertFalse(actual["main_power"])
        profile = capture(actual)
        self.assertEqual(
            profile, {"main_power": False, "ambient_power": True, "ambient_brightness": 32, "ambient_kelvin": 4000}
        )
        self.assertTrue(equal(profile, actual))
        self.assertFalse(equal({"ambient_rgb": 16731498}, actual))
        self.assertNotIn("main_power", normalized({"power": "on", "bg_power": "on"}))

    def test_disjoint_channel_settings_can_share_the_same_minute(self):
        self.assertFalse(actions_conflict({"main_power": False}, {"ambient_power": True}))
        self.assertTrue(actions_conflict({"main_power": False}, {"main_brightness": 44}))
        self.assertTrue(actions_conflict({"ambient_kelvin": 4000}, {"ambient_rgb": 16731498}))
        self.assertTrue(actions_conflict({"profile": "one"}, {"profile": "two"}))

    def test_zero_hue_and_zero_saturation_are_valid(self):
        action = Action(ambient_hue=0, ambient_saturation=0)
        self.assertEqual(action.model_dump(exclude_none=True), {"ambient_hue": 0, "ambient_saturation": 0})

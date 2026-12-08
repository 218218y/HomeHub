import unittest
from unittest.mock import patch

import hardware_scope as scope


class HardwareScopeTests(unittest.TestCase):
    def test_production_reservation_and_transport_are_unchanged(self):
        self.assertIsNone(scope.read_test_scope({}))
        self.assertIsNone(scope.read_test_scope({"HOMEHUB_TEST_LOCAL_ONLY": "1"}))
        with patch.object(scope, "TEST_SCOPE", None):
            self.assertEqual(scope.reservation_name("Global\\Lighting"), "Global\\Lighting")
            scope.require_physical_transport()

    def test_only_explicit_validated_scopes_can_be_isolated(self):
        token = "a" * 32
        for environment in (
            {"HOMEHUB_LIGHTING_TEST_SCOPE": token},
            {"HOMEHUB_TEST_LOCAL_ONLY": "0", "HOMEHUB_LIGHTING_TEST_SCOPE": token},
            {"HOMEHUB_TEST_LOCAL_ONLY": "1", "HOMEHUB_LIGHTING_TEST_SCOPE": ""},
            {"HOMEHUB_TEST_LOCAL_ONLY": "1", "HOMEHUB_LIGHTING_TEST_SCOPE": "../bad"},
            {"HOMEHUB_TEST_LOCAL_ONLY": "1", "HOMEHUB_LIGHTING_TEST_SCOPE": "A" * 32},
        ):
            with self.subTest(environment=environment), self.assertRaises(ValueError):
                scope.read_test_scope(environment)
        self.assertEqual(scope.read_test_scope({"HOMEHUB_TEST_LOCAL_ONLY": "1",
                                                "HOMEHUB_LIGHTING_TEST_SCOPE": token}), token)

    def test_test_reservation_is_separate_and_physical_transport_is_denied(self):
        name = "Global\\Lighting"
        for token in ("a" * 32, "b" * 32):
            with patch.object(scope, "TEST_SCOPE", token):
                self.assertEqual(scope.reservation_name(name), f"{name}.Test.{token}")
                with self.assertRaisesRegex(OSError, "Physical Lighting transport is disabled"):
                    scope.require_physical_transport()

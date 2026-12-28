import os
import unittest
from unittest.mock import patch

from local_home.navigation import home_origin


class NavigationTests(unittest.TestCase):
    def test_only_a_real_port_reaches_the_home_address(self):
        for port in ["", "0", "1023", "99999", "1; frame-ancestors *", "123456789012345678901234567890", "１２３４５"]:
            with self.subTest(port=port), patch.dict(os.environ, {"HOMEHUB_HOME_PORT": port}):
                self.assertEqual(home_origin(), "http://127.0.0.1:38732")
        for port in ["1024", "65535"]:
            with self.subTest(port=port), patch.dict(os.environ, {"HOMEHUB_HOME_PORT": port}):
                self.assertEqual(home_origin(), "http://127.0.0.1:" + port)

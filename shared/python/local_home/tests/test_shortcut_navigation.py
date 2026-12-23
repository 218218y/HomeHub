import os
import unittest
from unittest.mock import patch

from local_home.navigation_policy import shortcut_frame_policy


class ShortcutNavigationTests(unittest.TestCase):
    def ancestor(self, **overrides):
        request = {"method": "GET", "path": "/", "destination": "iframe", "site": "same-site", "ids": ["ac-1"]}
        return shortcut_frame_policy(**{**request, **overrides})

    def test_only_exact_local_hub_may_embed_shortcut(self):
        with patch.dict(os.environ, {"HOMEHUB_HOME_PORT": "38888"}):
            self.assertEqual(self.ancestor(), "http://127.0.0.1:38888")
            self.assertEqual(self.ancestor(ids=["a:b"]), "http://127.0.0.1:38888")
            for denied in [
                {"ids": []},
                {"ids": ["a", "b"]},
                {"ids": ["a", "a"]},
                {"ids": ["../api"]},
                {"ids": [""]},
                {"ids": ["a" * 97]},
                {"ids": ["a\n"]},
                {"path": "/api/devices"},
                {"method": "POST"},
                {"site": "cross-site"},
                {"site": None},
                {"destination": "document"},
                {"destination": None},
            ]:
                with self.subTest(denied=denied):
                    self.assertEqual(self.ancestor(**denied), "'none'")

    def test_invalid_hub_port_never_injected_into_csp(self):
        for port in ["", "0", "1023", "99999", "1; frame-ancestors *", "123456789012345678901234567890", "１２３４５"]:
            with self.subTest(port=port), patch.dict(os.environ, {"HOMEHUB_HOME_PORT": port}):
                self.assertEqual(self.ancestor(), "http://127.0.0.1:38732")
        for port in ["1024", "65535"]:
            with self.subTest(port=port), patch.dict(os.environ, {"HOMEHUB_HOME_PORT": port}):
                self.assertEqual(self.ancestor(), "http://127.0.0.1:" + port)

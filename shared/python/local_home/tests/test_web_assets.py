import mimetypes
import unittest

from local_home.web_assets import cache_control


class WebAssetTests(unittest.TestCase):
    def test_browsers_keep_only_the_typeface(self):
        font = "/assets/heebo-hebrew.woff2"
        self.assertEqual(mimetypes.guess_type(font)[0], "font/woff2")
        self.assertEqual(cache_control(font, 200), "max-age=604800")
        self.assertEqual(cache_control(font, 404), "no-store")
        self.assertEqual(cache_control("/assets/index.js", 200), "no-store")
        self.assertEqual(cache_control("/api/devices", 200), "no-store")

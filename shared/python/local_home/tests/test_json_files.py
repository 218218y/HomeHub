import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from local_home import json_files
from local_home.json_files import read_json, write_json


class JsonFileTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "shared.json"
        waits = patch.object(json_files, "RETRY_AFTER", (0, 0))
        waits.start()
        self.addCleanup(waits.stop)

    def refuse(self, target, name, times):
        real, calls = getattr(target, name), []

        def call(*args, **kwargs):
            calls.append(args)
            if len(calls) <= times:
                raise PermissionError(13, "in use")
            return real(*args, **kwargs)

        return patch.object(target, name, call), calls

    def test_a_file_that_is_in_use_for_a_moment_is_read_and_replaced(self):
        replacing, calls = self.refuse(os, "replace", 2)
        with replacing:
            write_json(self.path, {"שם": 1})
        self.assertEqual(len(calls), 3)
        reading, calls = self.refuse(Path, "open", 2)
        with reading:
            self.assertEqual(read_json(self.path, None), {"שם": 1})
        self.assertEqual(len(calls), 3)

    def test_a_file_that_stays_in_use_is_reported_and_leaves_no_draft(self):
        self.path.write_text(json.dumps({"kept": True}), encoding="utf-8")
        replacing, _ = self.refuse(os, "replace", 9)
        with replacing, self.assertRaises(PermissionError):
            write_json(self.path, {})
        self.assertEqual(read_json(self.path, None), {"kept": True})
        self.assertEqual([item.name for item in self.path.parent.iterdir()], [self.path.name])

    def test_missing_and_oversized_files(self):
        self.assertEqual(read_json(self.path, {"fallback": True}), {"fallback": True})
        self.path.write_bytes(b" " * (json_files.LIMIT + 1))
        with self.assertRaises(ValueError):
            read_json(self.path, None)

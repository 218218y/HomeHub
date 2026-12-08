"""Regression tests for the source pin, independent of Git history/network."""
import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

BUILD = Path(__file__).resolve().parents[1] / "build"
spec = importlib.util.spec_from_file_location("repack", BUILD / "repack-xiaomi-bridge.py")
repack = importlib.util.module_from_spec(spec)
spec.loader.exec_module(repack)

# The actual historical pin from the fixed base commit.
BASE_PIN = json.dumps({
    "revision": "707c1458dd1b771dd5af79646e81e91b1e678996",
    "internalSha256": "cf42f2aa292853ca635bb326e15c9767ca16d9c6a9c26fa1723c76e3520297b3",
    "archiveSha256": repack.BASE_SHA,
    "go": "1.26.0",
    "go2rtc": "1.10.0",
}).encode()


class RepackTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.module = self.root / "go.mod"
        self.archive = b"archive fixture"
        self.internal = [("internal/example.go", b"package example\n")]

    def set_versions(self, go="1.26.11", library="1.10.0"):
        self.module.write_text(
            f"module example\n\ngo {go}\n\nrequire (\n"
            f"\tgithub.com/AlexxIT/go2rtc v{library}\n)\n", encoding="utf-8"
        )

    def pin(self):
        return repack.build_pin(BASE_PIN, self.internal, self.archive, self.module)

    def test_toolchain_update_changes_metadata_not_source_identity(self):
        self.set_versions(go="1.26.0")
        old = json.loads(self.pin())
        self.set_versions()
        new = json.loads(self.pin())
        self.assertEqual(new["go"], "1.26.11")
        self.assertEqual({k for k in new if new[k] != old[k]}, {"go"})
        self.assertEqual(new["revision"], json.loads(BASE_PIN)["revision"])
        self.assertEqual(new["archiveSha256"], repack.sha256(self.archive))
        self.set_versions(library="1.11.0")
        next_pin = json.loads(self.pin())
        self.assertEqual(next_pin["go2rtc"], "1.11.0")
        self.assertEqual({k for k in next_pin if next_pin[k] != new[k]}, {"go2rtc"})

    def test_current_archive_and_module_produce_committed_pin(self):
        # No historical archive is needed for this isolated metadata regression.
        # The CI reconstruction additionally applies all patches to the real base.
        archive = (BUILD / repack.ARCHIVE).read_bytes()
        with zipfile.ZipFile(BUILD / repack.ARCHIVE) as source:
            internal = sorted((name.removeprefix("bridge/"), source.read(name))
                              for name in source.namelist()
                              if name.startswith("bridge/internal/") and not name.endswith("/"))
        pin = repack.build_pin(BASE_PIN, internal, archive, BUILD / "go.mod")
        repack.verify_snapshot(archive, pin)

    def test_single_require_and_comments(self):
        self.module.write_bytes(b"module example\r\ngo 1.26.11 // version\r\n"
                                b"require github.com/AlexxIT/go2rtc v1.10.0\r\n")
        self.assertEqual(repack.module_versions(self.module),
                         {"go": "1.26.11", "go2rtc": "1.10.0"})

    def test_missing_ambiguous_or_unpinned_versions_fail(self):
        good = "go 1.26.11\nrequire github.com/AlexxIT/go2rtc v1.10.0\n"
        for content, error in [
            (good.replace("go 1.26.11\n", ""), "Go release"),
            (good + "go 1.26.12\n", "Go release"),
            (good.replace("1.26.11", "1.26"), "Go release"),
            (good.replace("require", "exclude"), "go2rtc release"),
            (good.replace("v1.10.0", "v1.10.0-rc.1"), "go2rtc release"),
            (good + "require github.com/AlexxIT/go2rtc v1.11.0\n", "go2rtc release"),
            (good.replace("require ", "require (\n"), "unclosed require block"),
        ]:
            with self.subTest(content=content):
                self.module.write_text(content, encoding="utf-8")
                with self.assertRaisesRegex(SystemExit, error):
                    repack.module_versions(self.module)

    def test_verification_rejects_stale_metadata_and_tampered_archive(self):
        self.set_versions()
        expected = self.pin()
        archive_path = self.root / repack.ARCHIVE
        pin_path = self.root / repack.PIN
        archive_path.write_bytes(self.archive)
        pin_path.write_bytes(expected)
        with patch.object(repack, "BUILD", self.root):
            repack.verify_snapshot(self.archive, expected)
            stale = json.loads(expected)
            stale["go"] = "1.26.0"
            pin_path.write_text(json.dumps(stale), encoding="utf-8")
            with self.assertRaisesRegex(SystemExit, r"metadata differs: go\."):
                repack.verify_snapshot(self.archive, expected)
            self.assertEqual(json.loads(pin_path.read_bytes()), stale)
            pin_path.write_bytes(expected)
            archive_path.write_bytes(self.archive + b"changed")
            with self.assertRaisesRegex(SystemExit, "archive differs.*SHA-256"):
                repack.verify_snapshot(self.archive, expected)
            self.assertEqual(archive_path.read_bytes(), self.archive + b"changed")


if __name__ == "__main__":
    unittest.main()

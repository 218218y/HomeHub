import importlib.util
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from python_lock_contract import APPS, LOCK_NAME, ROOT, parse_lock, pip_environment, validate_lock

spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("Prepare-PythonBuild.py"))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class PrepareTests(unittest.TestCase):
    def test_all_committed_locks_cover_direct_build_test_requirements(self):
        for app in APPS:
            with self.subTest(app=app):
                entries = validate_lock(app, (ROOT / "apps" / app / LOCK_NAME).read_text())
                self.assertIn("pyinstaller", entries)
                self.assertIn("httpx", entries)
                self.assertIn("tzdata", entries)
                self.assertIn("setuptools", entries)
                self.assertNotIn("pip", entries)

    def test_bad_hash_duplicate_unexpected_options_and_platform_rejected(self):
        text = (ROOT / "apps/aircare" / LOCK_NAME).read_text()
        lines = text.splitlines()
        for invalid in [
            text.replace("Windows x64", "Linux"),
            text + lines[1] + "\n",
            text + "--extra-index-url https://example.invalid\n",
            text.replace("--hash=sha256:", "--hash=md5:", 1),
        ]:
            with self.subTest(invalid=invalid[-100:]), self.assertRaises(ValueError):
                parse_lock(invalid)

    def test_stale_direct_requirement_rejected(self):
        text = (ROOT / "apps/aircare" / LOCK_NAME).read_text()
        with self.assertRaisesRegex(ValueError, "fastapi"):
            validate_lock("aircare", text.replace("fastapi==0.165.2", "fastapi==0.165.0"))
        with self.assertRaisesRegex(ValueError, "httpx"):
            validate_lock("aircare", "\n".join(line for line in text.splitlines() if not line.startswith("httpx==")))

    def test_pip_environment_disables_ambient_indexes_and_config(self):
        with patch.dict(
            os.environ,
            {
                "PIP_INDEX_URL": "https://untrusted.invalid",
                "pip_extra_index_url": "https://untrusted.invalid",
                "PIP_CONFIG_FILE": "bad.ini",
            },
        ):
            env = pip_environment()
            self.assertEqual(env["PIP_CONFIG_FILE"], os.devnull)
            self.assertEqual([k for k in env if k.upper().startswith("PIP_")], ["PIP_CONFIG_FILE"])

    def test_inventory_must_match_all_distributions(self):
        expected = {"pip": "1", "local-home-scheduler": "0.2.0", "fastapi": "2"}
        prepare.check_inventory(expected, expected)
        for actual in [{**expected, "extra": "1"}, {**expected, "fastapi": "1"}, {"pip": "1"}]:
            with self.assertRaises(ValueError):
                prepare.check_inventory(actual, expected)

    def fixture(self, root):
        app = root / "apps/aircare"
        app.mkdir(parents=True)
        for name in ("requirements.txt", LOCK_NAME):
            shutil.copy2(ROOT / "apps/aircare" / name, app / name)
        shutil.copytree(ROOT / "shared/python/local_home", root / "shared/python/local_home")
        (root / "scripts").mkdir()
        for name in ("Prepare-PythonBuild.py", "python_lock_contract.py"):
            shutil.copy2(ROOT / "scripts" / name, root / "scripts" / name)
        return app

    def test_new_environment_uses_hashes_and_offline_local_build_then_reuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = self.fixture(root)
            old = app / ".venv"
            old.mkdir()
            (old / "keep").write_text("unchanged")

            def create(env):
                (env / "Scripts").mkdir()
                (env / "Scripts/python.exe").touch()

            with (
                patch.object(prepare.venv.EnvBuilder, "create", side_effect=create) as creator,
                patch.object(prepare, "pip") as pip,
                patch.object(prepare, "verify") as verify,
            ):
                path = prepare.prepare("aircare", root)
                self.assertTrue(path.is_file())
                self.assertEqual(creator.call_count, 1)
                self.assertIn("--require-hashes", pip.call_args_list[0].args)
                self.assertIn("--only-binary=:all:", pip.call_args_list[0].args)
                for flag in ("--no-index", "--no-deps", "--no-build-isolation"):
                    self.assertIn(flag, pip.call_args_list[1].args)
                self.assertEqual(prepare.prepare("aircare", root), path)
                self.assertEqual(pip.call_count, 2)
                self.assertEqual(verify.call_count, 2)
                self.assertEqual((old / "keep").read_text(), "unchanged")
                shared = root / "shared/python/local_home/local_home/__init__.py"
                shared.write_text(shared.read_text() + "\n# changed source\n")
                self.assertNotEqual(prepare.prepare("aircare", root), path)
                self.assertEqual(creator.call_count, 2)

    def test_failed_install_leaves_no_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = self.fixture(root)
            with (
                patch.object(prepare.venv.EnvBuilder, "create"),
                patch.object(prepare, "pip", side_effect=RuntimeError("download failed")),
            ):
                with self.assertRaisesRegex(RuntimeError, "download failed"):
                    prepare.prepare("aircare", root)
            self.assertEqual([path for path in (app / ".venv-build").iterdir() if path.is_dir()], [])

    def test_an_interrupted_preparation_is_made_again_and_a_running_one_is_left_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = self.fixture(root)
            interrupted = app / ".venv-build" / prepare.fingerprint(app, root)[:24]
            other = app / ".venv-build/another-cache"
            for directory in (interrupted, other):
                directory.mkdir(parents=True)
                (directory / "left").write_text("part of an environment")
            lock = interrupted.with_name(f"{interrupted.name}.lock")
            with (
                patch.object(prepare.venv.EnvBuilder, "create") as creator,
                patch.object(prepare, "pip"),
                patch.object(prepare, "verify"),
            ):
                with prepare.only_builder(lock), self.assertRaisesRegex(ValueError, "Another build"):
                    prepare.prepare("aircare", root)
                self.assertTrue((interrupted / "left").is_file())
                creator.assert_not_called()

                prepare.prepare("aircare", root)
                self.assertFalse((interrupted / "left").exists())
                self.assertTrue((interrupted / ".homehub-lock").is_file())
                self.assertTrue((other / "left").is_file())
                prepare.prepare("aircare", root)
                self.assertEqual(creator.call_count, 1)

    def test_an_interrupted_environment_that_cannot_be_removed_is_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = self.fixture(root)
            interrupted = app / ".venv-build" / prepare.fingerprint(app, root)[:24]
            interrupted.mkdir(parents=True)
            with (
                patch.object(prepare.shutil, "rmtree", side_effect=PermissionError("in use")),
                patch.object(prepare, "pip") as pip,
                self.assertRaisesRegex(ValueError, interrupted.name),
            ):
                prepare.prepare("aircare", root)
            pip.assert_not_called()

    def test_cache_symlink_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = self.fixture(root)
            outside = root / "outside"
            outside.mkdir()
            try:
                (app / ".venv-build").symlink_to(outside, target_is_directory=True)
            except OSError:
                self.skipTest("symlinks unavailable")
            with self.assertRaisesRegex(ValueError, "linked"):
                prepare.prepare("aircare", root)

    def test_workflows_and_packager_use_the_same_locks(self):
        quality = (ROOT / ".github/workflows/windows-quality.yml").read_text()
        candidate = (ROOT / ".github/workflows/windows-candidate.yml").read_text()
        self.assertIn("apps/${{ matrix.component }}/python-build.lock", quality)
        self.assertIn("scripts/test-prepare-python-build.py", quality)
        self.assertIn("apps/*/python-build.lock", candidate)
        self.assertIn("Prepare-PythonBuild.py --check", candidate)
        self.assertIn("Get-HomeHubBuildPython $source", (ROOT / "scripts/Build.ps1").read_text())


if __name__ == "__main__":
    unittest.main()

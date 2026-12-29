import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("resolve_locks", Path(__file__).with_name("Resolve-PythonLocks.py"))
locks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(locks)


def package(
    name="Example_Pkg",
    version="1.2.3",
    digest="a" * 64,
    url="https://files.pythonhosted.org/packages/example.whl",
    **kwargs,
):
    return {
        "metadata": {"name": name, "version": version},
        "download_info": {"url": url, "archive_info": {"hashes": {"sha256": digest}}},
        **kwargs,
    }


class LockTests(unittest.TestCase):
    def report(self, *packages):
        return {"version": "1", "install": list(packages)}

    def test_canonical_sorted_output(self):
        lines = locks.lock_from_report(self.report(package("Zoo"), package())).splitlines()
        self.assertEqual(
            lines[1:], [f"example-pkg==1.2.3 --hash=sha256:{'a' * 64}", f"zoo==1.2.3 --hash=sha256:{'a' * 64}"]
        )

    def test_reject_unhashed_direct_yanked_and_source(self):
        for item in (
            package(digest=""),
            package(is_direct=True),
            package(is_yanked=True),
            package(url="https://files.pythonhosted.org/packages/source.tar.gz"),
            package(url="https://other.example/example.whl"),
            package(name="bad\nname"),
            package(version="1 --extra-index-url bad"),
        ):
            with self.subTest(item=item), self.assertRaises(ValueError):
                locks.lock_from_report(self.report(item))

    def test_reject_duplicate_and_empty(self):
        for report in (
            self.report(),
            self.report(package(), package("example-pkg")),
            {"version": "2", "install": [package()]},
        ):
            with self.assertRaises(ValueError):
                locks.lock_from_report(report)

    def test_a_named_update_keeps_every_other_locked_version(self):
        lock = locks.lock_from_report(self.report(package("Zoo"), package(), package("uvicorn", "0.1")))
        self.assertEqual(locks.kept_versions(lock, ["Uvicorn"]), "example-pkg==1.2.3\nzoo==1.2.3\n")

    def test_a_named_update_may_belong_to_one_app_only(self):
        both = [locks.lock_from_report(self.report(package("Zoo"))), locks.lock_from_report(self.report(package()))]
        locks.check_names(both, ["zoo", "Example.pkg"])
        with self.assertRaisesRegex(ValueError, "unknown"):
            locks.check_names(both, ["zoo", "unknown"])

    def test_build_scripts_use_the_shared_locked_environment(self):
        build_scripts = {
            "aircare": "Build.ps1",
            "climate": "windows/build.ps1",
            "lighting": "windows/Build.ps1",
            "switcher": "Build.ps1",
        }
        for app, path in build_scripts.items():
            source = (locks.ROOT / "apps" / app / path).read_text(encoding="utf-8-sig")
            self.assertIn("Get-HomeHubBuildPython", source)
            self.assertNotIn("pip install", source)
            self.assertNotIn("Install-LocalHomePackage", source)
        helper = (locks.ROOT / "shared/powershell/InstallLocalHome.ps1").read_text(encoding="utf-8-sig")
        self.assertIn("Prepare-PythonBuild.py", helper)
        self.assertNotIn("pip install", helper)

    def test_build_inputs_cover_four_apps_and_shared_scheduler(self):
        for app in locks.APPS:
            args = locks.inputs_for(app)
            self.assertTrue(Path(args[1]).is_file())
            self.assertIn("pyinstaller==6.22.3", args)
            self.assertEqual(sum(argument.startswith("httpx==") for argument in args), 1)
            self.assertIn("tzdata==2026.6", args)
            self.assertIn("setuptools>=77", args)
        self.assertTrue(locks.inputs_for("switcher")[1].endswith("requirements-dev.txt"))


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Resolve and verify Windows build/test dependency lock candidates, without modifying source."""
import argparse
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import tomllib
from urllib.parse import urlsplit
import venv

ROOT = Path(__file__).resolve().parents[1]
APPS = ("aircare", "climate", "lighting", "switcher")
INDEX = "https://pypi.org/simple"
NAME = re.compile(r"[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*")
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9.!+_-]*")
SHA256 = re.compile(r"[0-9a-f]{64}")


def lock_from_report(report):
    """Accept only named, versioned PyPI wheels with a verified report SHA-256."""
    if report.get("version") != "1" or not isinstance(report.get("install"), list):
        raise ValueError("Unsupported pip installation report")
    entries = {}
    for item in report["install"]:
        metadata = item["metadata"]
        name, version = metadata["name"], metadata["version"]
        download = item["download_info"]
        url = urlsplit(download["url"])
        digest = download.get("archive_info", {}).get("hashes", {}).get("sha256", "")
        if (not NAME.fullmatch(name) or not VERSION.fullmatch(version)
                or item.get("is_direct") or item.get("is_yanked")
                or url.scheme != "https" or url.netloc != "files.pythonhosted.org"
                or not url.path.lower().endswith(".whl") or not SHA256.fullmatch(digest)):
            raise ValueError(f"Unapproved package artifact in report: {name}")
        canonical = re.sub(r"[-_.]+", "-", name).lower()
        if canonical in entries:
            raise ValueError(f"Duplicate package in report: {canonical}")
        entries[canonical] = f"{canonical}=={version} --hash=sha256:{digest}"
    if not entries:
        raise ValueError("Empty pip installation report")
    return "# Windows x64 / Python 3.14.10; candidate build + test dependencies.\n" + "\n".join(entries[k] for k in sorted(entries)) + "\n"


def inputs_for(app):
    # Match the current four build scripts and the common test helper. Local
    # scheduler source is built separately; resolve its declared dependencies.
    project = ROOT / "apps" / app
    shared = tomllib.loads((ROOT / "shared/python/local_home/pyproject.toml").read_text(encoding="utf-8"))
    extra = ["pyinstaller==6.22.3", "httpx==0.28.1", *shared["project"]["dependencies"], *shared["build-system"]["requires"]]
    if app == "lighting":
        extra.append("pywin32==312")
    requirements = project / ("requirements-dev.txt" if app == "switcher" else "requirements.txt")
    return ["-r", str(requirements), *extra]


def pip(python, *args):
    # Isolated ignores ambient PIP_* and user configuration. Explicit index and
    # wheel-only policy prevent an unexpected source build during resolution.
    subprocess.run([str(python), "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", *args], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts/python-lock-candidates")
    args = parser.parse_args()
    if sys.platform != "win32" or platform.machine().lower() not in ("amd64", "x86_64") or sys.maxsize <= 2**32 or platform.python_version() != "3.14.10":
        parser.error("Run with the pinned Windows x64 Python 3.14.10 interpreter")
    output = args.output.resolve()
    if output.exists():
        parser.error(f"Output already exists; choose a new directory: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="homehub-python-lock-", dir=output.parent) as temp:
        scratch = Path(temp)
        result = scratch / "result"
        result.mkdir()
        for app in APPS:
            print(f"Resolving {app}", flush=True)
            env = scratch / app
            venv.EnvBuilder(with_pip=True).create(env)
            python = env / "Scripts/python.exe"
            report = scratch / f"{app}.json"
            pip(python, "install", "--index-url", INDEX, "--dry-run", "--ignore-installed", "--only-binary=:all:", "--report", str(report), *inputs_for(app))
            candidate = result / f"{app}.lock.txt"
            candidate.write_text(lock_from_report(json.loads(report.read_text(encoding="utf-8"))), encoding="utf-8", newline="\n")
            pip(python, "install", "--index-url", INDEX, "--ignore-installed", "--require-hashes", "--only-binary=:all:", "-r", str(candidate))
            pip(python, "check")
        # Publish only when every candidate has actually installed successfully.
        os.rename(result, output)
    print(f"Verified dependency candidates: {output}")
    print("These candidates are not active build locks; review and qualify them before integration.")


if __name__ == "__main__":
    main()

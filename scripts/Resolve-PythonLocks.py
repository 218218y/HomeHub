#!/usr/bin/env python3
"""Resolve and verify Windows build/test dependency lock candidates, without modifying source."""

import argparse
import json
import os
import platform
import subprocess
import sys
import tempfile
import venv
from pathlib import Path
from urllib.parse import urlsplit

from python_lock_contract import (
    APPS,
    HEADER,
    INDEX,
    LOCK_NAME,
    NAME,
    PYTHON_VERSION,
    ROOT,
    SHA256,
    VERSION,
    canonical,
    inputs_for,
    parse_lock,
    pip_environment,
    validate_lock,
)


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
        if (
            not NAME.fullmatch(name)
            or not VERSION.fullmatch(version)
            or item.get("is_direct")
            or item.get("is_yanked")
            or url.scheme != "https"
            or url.netloc != "files.pythonhosted.org"
            or not url.path.lower().endswith(".whl")
            or not SHA256.fullmatch(digest)
        ):
            raise ValueError(f"Unapproved package artifact in report: {name}")
        key = canonical(name)
        if key in entries:
            raise ValueError(f"Duplicate package in report: {key}")
        entries[key] = f"{key}=={version} --hash=sha256:{digest}"
    if not entries:
        raise ValueError("Empty pip installation report")
    return HEADER + "\n" + "\n".join(entries[k] for k in sorted(entries)) + "\n"


def kept_versions(lock, updated):
    """Constraints that hold every locked package at its version, except the named ones."""
    names = {canonical(name) for name in updated}
    return "".join(f"{name}=={version}\n" for name, (version, _) in parse_lock(lock).items() if name not in names)


def check_names(locks, updated):
    """A named package may belong to one app only, but a name that no app has is a mistake."""
    known = {name for lock in locks for name in parse_lock(lock)}
    unknown = {canonical(name) for name in updated} - known
    if unknown:
        raise ValueError(f"Not in any lock: {', '.join(sorted(unknown))}")


def pip(python, *args):
    # Isolated ignores ambient PIP_* and user configuration. Explicit index and
    # wheel-only policy prevent an unexpected source build during resolution.
    subprocess.run(
        [str(python), "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-input", *args],
        check=True,
        env=pip_environment(),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts/python-lock-candidates")
    parser.add_argument(
        "--only",
        action="append",
        metavar="PACKAGE",
        help="Update this package and keep the others at their locked version",
    )
    args = parser.parse_args()
    if (
        sys.platform != "win32"
        or platform.machine().lower() not in ("amd64", "x86_64")
        or sys.maxsize <= 2**32
        or platform.python_version() != PYTHON_VERSION
    ):
        parser.error("Run with the pinned Windows x64 Python 3.14.10 interpreter")
    output = args.output.resolve()
    if output.exists():
        parser.error(f"Output already exists; choose a new directory: {output}")
    present = {app: (ROOT / "apps" / app / LOCK_NAME).read_text(encoding="utf-8") for app in APPS}
    if args.only:
        check_names(present.values(), args.only)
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
            constraints = scratch / f"{app}.constraints.txt"
            if args.only:
                constraints.write_text(kept_versions(present[app], args.only), encoding="utf-8", newline="\n")
            pip(
                python,
                "install",
                "--index-url",
                INDEX,
                "--dry-run",
                "--ignore-installed",
                "--only-binary=:all:",
                "--report",
                str(report),
                *(["-c", str(constraints)] if args.only else []),
                *inputs_for(app),
            )
            candidate = result / f"{app}.lock.txt"
            candidate.write_text(
                lock_from_report(json.loads(report.read_text(encoding="utf-8"))), encoding="utf-8", newline="\n"
            )
            validate_lock(app, candidate.read_text(encoding="utf-8"))
            pip(
                python,
                "install",
                "--index-url",
                INDEX,
                "--ignore-installed",
                "--require-hashes",
                "--only-binary=:all:",
                "-r",
                str(candidate),
            )
            pip(python, "check")
        # Publish only when every candidate has actually installed successfully.
        os.rename(result, output)
    print(f"Verified dependency candidates: {output}")
    print("These candidates are not active build locks; review and qualify them before integration.")


if __name__ == "__main__":
    main()

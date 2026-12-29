#!/usr/bin/env python3
"""Prepare an isolated, content-addressed Windows build environment. Stdout is JSON path only."""

import argparse
import contextlib
import ensurepip
import hashlib
import json
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
import venv
from pathlib import Path

from python_lock_contract import (
    APPS,
    INDEX,
    LOCK_NAME,
    PYTHON_VERSION,
    ROOT,
    canonical,
    pip_environment,
    shared_metadata,
    validate_lock,
)


def require_windows():
    if (
        sys.platform != "win32"
        or platform.machine().lower() not in ("amd64", "x86_64")
        or sys.maxsize <= 2**32
        or platform.python_version() != PYTHON_VERSION
    ):
        raise ValueError(f"Use Windows x64 Python {PYTHON_VERSION} for HomeHub builds")


def fingerprint(project, root=ROOT):
    digest = hashlib.sha256()
    shared = root / "shared/python/local_home"
    files = [project / LOCK_NAME, shared / "pyproject.toml", *sorted((shared / "local_home").glob("*.py"))]
    files += [root / "scripts/Prepare-PythonBuild.py", root / "scripts/python_lock_contract.py"]
    for path in files:
        digest.update(str(path.relative_to(root)).encode())
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    digest.update(json.dumps([PYTHON_VERSION, ensurepip.version(), sys.executable], ensure_ascii=True).encode())
    return digest.hexdigest()


def safe_directory(path):
    if path.exists() or path.is_symlink():
        info = path.lstat()
        if (
            not path.is_dir()
            or path.is_symlink()
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise ValueError(f"Refusing linked or non-directory build cache: {path}")


def run(python, *args):
    # Keep stdout reserved for the machine-readable path even under Windows
    # PowerShell 5.1; show subprocess diagnostics only on failure.
    result = subprocess.run(
        [str(python), "-I", "-X", "utf8", *args],
        env=pip_environment(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if result.returncode:
        for message in (result.stdout, result.stderr):
            if message:
                print(message, file=sys.stderr, end="" if message.endswith("\n") else "\n")
        result.check_returncode()
    return result.stdout


def pip(python, *args):
    run(python, "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-input", *args)


def expected_inventory(entries, root=ROOT):
    project = shared_metadata(root)["project"]
    return {
        **{name: value[0] for name, value in entries.items()},
        "pip": ensurepip.version(),
        canonical(project["name"]): project["version"],
    }


def check_inventory(actual, expected):
    if actual != expected:
        missing = sorted(k for k in expected if actual.get(k) != expected[k])
        extra = sorted(set(actual) - set(expected))
        raise ValueError(f"Build environment differs from lock: missing/changed={missing}, extra={extra}")


def verify(python, expected):
    script = "import importlib.metadata as m,json; print(json.dumps([(d.metadata['Name'],d.version) for d in m.distributions()]))"
    raw = json.loads(run(python, "-c", script))
    actual = {canonical(name): version for name, version in raw}
    if len(actual) != len(raw):
        raise ValueError("Duplicate installed distributions in build environment")
    check_inventory(actual, expected)
    version = run(
        python,
        "-c",
        "import platform,sys; print(platform.python_version(),sys.maxsize>2**32,sys.prefix!=sys.base_prefix)",
    ).strip()
    if version != f"{PYTHON_VERSION} True True":
        raise ValueError("Build cache interpreter is not the pinned 64-bit virtual environment")
    pip(python, "check")


@contextlib.contextmanager
def only_builder(path):
    """The operating system gives the lock back when the process ends, however it ends."""
    with path.open("a+b") as file:
        try:
            if sys.platform == "win32":
                import msvcrt

                file.seek(0)
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise ValueError(
                f"Another build is preparing this environment now. Try again when it ends: {path}"
            ) from error
        yield


def remove_interrupted(environment):
    """Without its receipt no build ever received this directory, so nothing can be using it."""
    print(f"Removing a build environment whose preparation was interrupted: {environment}", file=sys.stderr)
    try:
        shutil.rmtree(environment)
    except OSError as error:
        raise ValueError(
            f"An interrupted build environment could not be removed. Delete this directory and try again: {environment} ({error})"
        ) from error


def prepare(app, root=ROOT):
    project = root / "apps" / app
    lock = project / LOCK_NAME
    entries = validate_lock(app, lock.read_text(encoding="utf-8"), root)
    expected = expected_inventory(entries, root)
    key = fingerprint(project, root)
    cache = project / ".venv-build"
    safe_directory(cache)
    cache.mkdir(exist_ok=True)
    environment = cache / key[:24]
    with only_builder(cache / f"{key[:24]}.lock"):
        return prepare_environment(root, lock, environment, key, expected)


def prepare_environment(root, lock, environment, key, expected):
    safe_directory(environment)
    python = environment / "Scripts/python.exe"
    receipt = environment / ".homehub-lock"
    if environment.exists():
        if receipt.is_file() and receipt.read_text(encoding="ascii").strip() == key:
            verify(python, expected)
            return python
        remove_interrupted(environment)
    # Do not touch other caches or .venv.
    environment.mkdir()
    try:
        venv.EnvBuilder(with_pip=True).create(environment)
        pip(
            python,
            "install",
            "--index-url",
            INDEX,
            "--ignore-installed",
            "--require-hashes",
            "--only-binary=:all:",
            "-r",
            str(lock),
        )
        source = root / "shared/python/local_home"
        with tempfile.TemporaryDirectory(prefix="homehub-local-home-") as scratch:
            staging = Path(scratch) / "local-home"
            (staging / "local_home").mkdir(parents=True)
            shutil.copy2(source / "pyproject.toml", staging / "pyproject.toml")
            for path in sorted((source / "local_home").glob("*.py")):
                shutil.copy2(path, staging / "local_home" / path.name)
            pip(python, "install", "--no-index", "--no-build-isolation", "--no-deps", str(staging))
        verify(python, expected)
        receipt.write_text(key + "\n", encoding="ascii")
        return python
    except BaseException:
        # Only this invocation's newly created environment, never a previous cache.
        shutil.rmtree(environment, ignore_errors=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", choices=APPS, nargs="?")
    parser.add_argument("--check", action="store_true", help="Validate committed locks without installing (any OS)")
    args = parser.parse_args()
    if args.check:
        for app in (args.app,) if args.app else APPS:
            entries = validate_lock(app, (ROOT / "apps" / app / LOCK_NAME).read_text(encoding="utf-8"))
            print(f"{app}: {len(entries)} locked wheels")
        return
    if not args.app:
        parser.error("Select one application")
    require_windows()
    print(json.dumps({"python": str(prepare(args.app))}, ensure_ascii=True))


if __name__ == "__main__":
    main()

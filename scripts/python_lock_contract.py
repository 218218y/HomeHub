"""Shared contract for Windows build/test dependency resolution and consumption."""

import os
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APPS = ("aircare", "climate", "lighting", "switcher")
PYTHON_VERSION = "3.14.10"
INDEX = "https://pypi.org/simple"
LOCK_NAME = "python-build.lock"
HEADER = f"# Windows x64 / Python {PYTHON_VERSION}; candidate build + test dependencies."
NAME = re.compile(r"[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*")
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9.!+_-]*")
SHA256 = re.compile(r"[0-9a-f]{64}")
LOCK_LINE = re.compile(r"([a-z0-9]+(?:-[a-z0-9]+)*)==([^ ]+) --hash=sha256:([0-9a-f]{64})")


def pip_environment():
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PIP_")}
    # Isolated mode alone still reads system and venv configuration files.
    env["PIP_CONFIG_FILE"] = os.devnull
    return env


def canonical(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def shared_metadata(root=ROOT):
    return tomllib.loads((root / "shared/python/local_home/pyproject.toml").read_text(encoding="utf-8"))


def test_client(root=ROOT):
    """The HTTP client that the tests of every app use. AirCare also runs on it, so its requirement decides."""
    return next(
        line for line in requirements_lines(root / "apps/aircare/requirements.txt") if line.startswith("httpx==")
    )


def inputs_for(app, root=ROOT):
    if app not in APPS:
        raise ValueError(f"Unknown Python build application: {app}")
    project = root / "apps" / app
    shared = shared_metadata(root)
    extras = [
        "pyinstaller==6.22.3",
        test_client(root),
        *shared["project"]["dependencies"],
        *shared["build-system"]["requires"],
    ]
    requirements = project / ("requirements-dev.txt" if app == "switcher" else "requirements.txt")
    return ["-r", str(requirements), *extras]


def requirements_lines(path, seen=None):
    """Only the simple requirement syntax used in the four Windows apps."""
    seen = set() if seen is None else seen
    if path in seen:
        raise ValueError(f"Circular requirements include: {path}")
    seen.add(path)
    for raw in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line == "-r requirements.txt" and path.name == "requirements-dev.txt":
            yield from requirements_lines(path.with_name("requirements.txt"), seen)
        else:
            yield line


def parse_lock(text):
    lines = text.splitlines()
    if not lines or lines[0] != HEADER:
        raise ValueError("Wrong Python lock platform/interpreter header")
    entries = {}
    for line in lines[1:]:
        if not line:
            continue
        match = LOCK_LINE.fullmatch(line)
        if not match or not VERSION.fullmatch(match[2]):
            raise ValueError(f"Invalid locked wheel entry: {line}")
        name, version, digest = match.groups()
        if name in entries:
            raise ValueError(f"Duplicate locked wheel: {name}")
        entries[name] = (version, digest)
    if not entries or "pip" in entries or "local-home-scheduler" in entries:
        raise ValueError("Expected external build/test wheels, excluding bootstrap pip and local source")
    return entries


def validate_lock(app, text, root=ROOT):
    entries = parse_lock(text)
    args = inputs_for(app, root)
    requirements = [*requirements_lines(Path(args[1])), *args[2:]]
    for requirement in requirements:
        # This is a Windows-only lock; reject unfamiliar markers rather than silently skip.
        pin, _, marker = requirement.partition(";")
        if marker and marker.strip() != 'sys_platform == "win32"':
            raise ValueError(f"Unsupported requirement marker: {requirement}")
        match = re.fullmatch(r"([A-Za-z0-9_.-]+)(==|>=)([A-Za-z0-9.!+_-]+)", pin.strip())
        if not match:
            raise ValueError(f"Unsupported build requirement: {requirement}")
        name, operator, version = match.groups()
        actual = entries.get(canonical(name), (None, None))[0]
        if operator == "==":
            valid = actual == version
        else:
            # The sole current minimum is the local setuptools build backend.
            valid = (
                canonical(name) == "setuptools"
                and actual is not None
                and re.fullmatch(r"\d+(?:\.\d+)*", actual) is not None
                and tuple(map(int, actual.split("."))) >= tuple(map(int, version.split(".")))
            )
        if not valid:
            raise ValueError(f"{app}: {requirement} is not satisfied by {actual}; regenerate {LOCK_NAME}")
    return entries

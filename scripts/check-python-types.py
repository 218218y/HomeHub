"""Check the types of every Python package with mypy, one process for each.

The applications import their own modules by bare names, and several of those
names repeat between applications. That is why one run cannot cover them all.
"""

import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHARED = ROOT / "shared/python/local_home"
PACKAGES = {
    "shared": (SHARED, ["-p", "local_home"]),
    "climate": (ROOT / "apps/climate", ["-p", "backend", "-m", "run"]),
    **{name: (ROOT / "apps" / name, None) for name in ("switcher", "lighting", "aircare")},
}


def check(name):
    folder, target = PACKAGES[name]
    target = target or sorted(path.name for path in folder.glob("*.py"))
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "mypy",
            "--config-file",
            ROOT / "pyproject.toml",
            "--cache-dir",
            ROOT / ".mypy_cache" / name,
        ]
        + target,
        cwd=folder,
        env={**os.environ, "MYPYPATH": str(SHARED), "PYTHONUTF8": "1"},
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return name, result.returncode, (result.stdout + result.stderr).strip()


def main():
    failed = False
    with ThreadPoolExecutor() as pool:
        for name, code, output in pool.map(check, PACKAGES):
            print(f"[{name}] {output}")
            failed = failed or code != 0
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())

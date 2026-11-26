"""Verify the versioned local-home-scheduler source snapshot."""

import argparse
import hashlib
from pathlib import Path
from shutil import copyfile


PACKAGE = Path(__file__).resolve().parent
FILES = ("pyproject.toml", *(f"local_home/{p.name}" for p in sorted((PACKAGE / "local_home").glob("*.py"))))


def manifest():
    lines = []
    for name in FILES:
        data = (PACKAGE / name).read_bytes().replace(b"\r\n", b"\n")
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {name}\n")
    return "".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sync-lighting", action="store_true", help="Publish the canonical Climate snapshot to sibling Lighting")
    args = parser.parse_args()
    expected = manifest()
    manifest_path = PACKAGE / "SHA256SUMS"
    if args.sync_lighting:
        if PACKAGE.parents[1].name.lower() != "climate":
            parser.error("Publish this snapshot from the Climate checkout")
        destination = PACKAGE.parents[2] / "lighting" / "packages" / "local_home"
        if not (destination / "pyproject.toml").is_file():
            parser.error("The Lighting checkout is missing")
        manifest_path.write_text(expected, encoding="ascii")
        for name in (*FILES, "verify_snapshot.py", "SHA256SUMS"):
            copyfile(PACKAGE / name, destination / name)
    elif not manifest_path.is_file() or manifest_path.read_text(encoding="ascii") != expected:
        parser.exit(1, "local-home-scheduler files do not match the published SHA256SUMS snapshot.\n")


if __name__ == "__main__":
    main()

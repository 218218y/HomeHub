"""Reproduce the Xiaomi source snapshot from its audited base and text patch."""

import argparse
import hashlib
import io
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

BUILD = Path(__file__).resolve().parent
ARCHIVE = "xiaomi-bridge-source.zip"
PIN = "bridge-source.json"
BASE = "3091807822c5238eb50ac02879e8f640450f9a9a"
BASE_SHA = "547d717ddacd5ab1e4271d0cd9fa5804343efdd2971b693c5f53367c586903e5"
BACKPORT_REVISION = "0024ebe8a550f8bbcf7f2ec8c96ee48878409a49"
PATCHES = (
    ("xiaomi-cs2-backports.patch", ("miss/client.go", "miss/cs2/conn.go")),
    ("xiaomi-operation-context.patch", ("cloud/api.go", "cloud/cloud.go", "stream/shared.go", "stream/stream.go")),
    ("xiaomi-enrollment.patch", ("cloud/api.go", "cloud/cloud.go")),
    ("xiaomi-shared-attach-context.patch", ("stream/shared.go",)),
    ("xiaomi-discovery-pagination.patch", ("cloud/api.go",)),
    ("xiaomi-opus-speaker.patch", ("miss/client.go", "miss/cs2/conn.go", "stream/stream.go")),
    ("xiaomi-miot-property-context.patch", ("cloud/api.go",)),
    ("xiaomi-catalogue-only-session.patch", ("stream/stream.go",)),
    ("xiaomi-camera-event-metadata.patch", ()),
    ("xiaomi-recording-event-index.patch", ("stream/stream.go",)),
    ("xiaomi-talk-receive.patch", ("stream/stream.go",)),
)


def sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def snapshot() -> tuple[bytes, bytes]:
    source = subprocess.check_output(
        ["git", "-C", str(BUILD), "show", f"{BASE}:apps/camera/build/{ARCHIVE}"]
    )
    if sha256(source) != BASE_SHA:
        raise SystemExit("The base Xiaomi archive does not match the reviewed snapshot.")
    with tempfile.TemporaryDirectory(prefix="homehub-xiaomi-source-") as folder:
        root = Path(folder)
        with zipfile.ZipFile(io.BytesIO(source)) as archive:
            archive.extractall(root)
        # The old Windows archive stores these patch preimages with CRLF.
        for patch, preimages in PATCHES:
            for path in preimages:
                file = root / "bridge" / "internal" / path
                file.write_bytes(file.read_bytes().replace(b"\r\n", b"\n"))
            subprocess.run(
                ["git", "-c", "core.autocrlf=false", "apply", "--no-index", "--whitespace=error-all", "-"],
                cwd=root,
                input=(BUILD / patch).read_bytes().replace(b"\r\n", b"\n"),
                check=True,
            )
        internal = sorted(
            (file.relative_to(root / "bridge").as_posix(), file.read_bytes())
            for file in (root / "bridge" / "internal").rglob("*")
            if file.is_file()
        )
        files = [(f"bridge/{path}", contents) for path, contents in internal]
        files.append(("LICENSE", (root / "LICENSE").read_bytes()))
        contents = io.BytesIO()
        with zipfile.ZipFile(contents, "w", compression=zipfile.ZIP_STORED) as archive:
            for path, data in files:
                entry = zipfile.ZipInfo(path, (2000, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, data)
    base_pin = subprocess.check_output(
        ["git", "-C", str(BUILD), "show", f"{BASE}:apps/camera/build/{PIN}"]
    )
    pin = json.loads(base_pin)
    pin["backportRevision"] = BACKPORT_REVISION
    pin["baseVersion"] = "0.7.11"
    pin["backportVersion"] = "0.7.13"
    pin["internalSha256"] = sha256(
        "\n".join(f"{path}={sha256(data)}" for path, data in internal).encode("utf-8")
    )
    pin["archiveSha256"] = sha256(contents.getvalue())
    return contents.getvalue(), (json.dumps(pin, indent=2) + "\n").encode("utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="Update the pinned ZIP and JSON.")
    args = parser.parse_args()
    archive, pin = snapshot()
    if args.write:
        (BUILD / ARCHIVE).write_bytes(archive)
        (BUILD / PIN).write_bytes(pin)
    elif (BUILD / ARCHIVE).read_bytes() != archive or json.loads((BUILD / PIN).read_bytes()) != json.loads(pin):
        raise SystemExit("The pinned Xiaomi bridge differs from the reconstructed source.")
    print(f"Xiaomi source archive SHA-256: {sha256(archive)}")


if __name__ == "__main__":
    main()

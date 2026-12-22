"""Reproduce the Xiaomi source snapshot from its audited base and text patch."""

import argparse
import hashlib
import io
import json
import re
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
    ("xiaomi-live-quality.patch", ("miss/client.go",)),
    ("xiaomi-authentication-response.patch", ("miss/client.go",)),
    ("xiaomi-reconnect-protocol.patch", ()),
    ("xiaomi-pcma-speaker.patch", ()),
    ("xiaomi-session-resume.patch", ()),
)


def sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def module_versions(path: Path) -> dict[str, str]:
    """Read the pinned build dependencies, not the historical source metadata.

    HomeHub uses stable, explicit versions in go.mod. Accept both forms of
    require directives; fail closed on missing, ambiguous or unpinned values.
    """
    go_versions = []
    library_versions = []
    in_require = False
    for line in path.read_text(encoding="utf-8").splitlines():
        fields = line.partition("//")[0].split()
        if not fields:
            continue
        if in_require:
            if fields == [")"]:
                in_require = False
                continue
            requirement = fields
        elif fields == ["require", "("]:
            in_require = True
            continue
        elif fields[0] == "require":
            requirement = fields[1:]
        else:
            if fields[0] == "go":
                go_versions.append(fields[1:])
            continue
        if requirement and requirement[0] == "github.com/AlexxIT/go2rtc":
            library_versions.append(requirement[1:])
    if in_require:
        raise SystemExit(f"{path}: unclosed require block.")
    if (len(go_versions) != 1 or len(go_versions[0]) != 1
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", go_versions[0][0])):
        raise SystemExit(f"{path}: expected one exact Go release (major.minor.patch).")
    if (len(library_versions) != 1 or len(library_versions[0]) != 1
            or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", library_versions[0][0])):
        raise SystemExit(f"{path}: expected one exact stable go2rtc release.")
    return {"go": go_versions[0][0], "go2rtc": library_versions[0][0][1:]}


def build_pin(base_pin: bytes, internal: list[tuple[str, bytes]], archive: bytes,
              module_path: Path) -> bytes:
    pin = json.loads(base_pin)
    pin.update(module_versions(module_path))
    pin["backportRevision"] = BACKPORT_REVISION
    pin["baseVersion"] = "0.7.11"
    pin["backportVersion"] = "0.7.13"
    pin["internalSha256"] = sha256(
        "\n".join(f"{path}={sha256(data)}" for path, data in internal).encode("utf-8")
    )
    pin["archiveSha256"] = sha256(archive)
    return (json.dumps(pin, indent=2) + "\n").encode("utf-8")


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
    archive = contents.getvalue()
    return archive, build_pin(base_pin, internal, archive, BUILD / "go.mod")


def verify_snapshot(archive: bytes, pin: bytes) -> None:
    actual_archive = (BUILD / ARCHIVE).read_bytes()
    if actual_archive != archive:
        raise SystemExit(
            "The pinned Xiaomi bridge archive differs from the reconstructed source. "
            f"Expected SHA-256 {sha256(archive)}, found {sha256(actual_archive)}."
        )
    actual_pin = json.loads((BUILD / PIN).read_bytes())
    expected_pin = json.loads(pin)
    if actual_pin != expected_pin:
        fields = sorted(key for key in actual_pin.keys() | expected_pin.keys()
                        if key not in actual_pin or key not in expected_pin
                        or actual_pin[key] != expected_pin[key])
        raise SystemExit("The pinned Xiaomi bridge metadata differs: " + ", ".join(fields) + ".")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="Update the pinned ZIP and JSON.")
    args = parser.parse_args()
    archive, pin = snapshot()
    if args.write:
        (BUILD / ARCHIVE).write_bytes(archive)
        (BUILD / PIN).write_bytes(pin)
    else:
        verify_snapshot(archive, pin)
    print(f"Xiaomi source archive SHA-256: {sha256(archive)}")


if __name__ == "__main__":
    main()

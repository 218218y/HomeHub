#!/usr/bin/env python3
"""Decode an explicitly exported HomeHub lab capture locally. No network.

WAVs contain the original speech: store/share only with participant consent.
The two files preserve packet order; gaps are reported rather than invented.
They are NOT time aligned; see packet atUs/pts in the input JSON for timing.
"""

import argparse
import base64
import json
import struct
import subprocess
import wave
from itertools import pairwise
from pathlib import Path

MAX_BYTES = 256 * 1024
MAX_PACKETS = 1024


def opus_samples(packet):
    if not packet:
        raise ValueError("empty Opus packet")
    toc = packet[0]
    config, code = toc >> 3, toc & 3
    per_frame = (
        [480, 960, 1920, 2880][config % 4]
        if config < 12
        else [480, 960][config % 2]
        if config < 16
        else [120, 240, 480, 960][config % 4]
    )
    if code == 3:
        if len(packet) < 2:
            raise ValueError("missing Opus frame count")
        frames = packet[1] & 63
    else:
        frames = 1 if code == 0 else 2
    count = frames * per_frame
    if not 0 < count <= 5760:
        raise ValueError("invalid Opus packet duration")
    return count


def ogg_crc(data):
    crc = 0
    for byte in data:
        crc ^= byte << 24
        for _ in range(8):
            crc = ((crc << 1) ^ (0x04C11DB7 if crc & 0x80000000 else 0)) & 0xFFFFFFFF
    return crc


def ogg_page(packet, seq, granule, flags):
    lacing = bytes([255] * (len(packet) // 255) + [len(packet) % 255])
    if len(lacing) > 255:
        raise ValueError("packet too large for one diagnostic Ogg page")
    page = bytearray(struct.pack("<4sBBQIIIB", b"OggS", 0, flags, granule, 1, seq, 0, len(lacing)) + lacing + packet)
    struct.pack_into("<I", page, 22, ogg_crc(page))
    return bytes(page)


def opus_ogg(packets):
    channels = 2 if any(p[0] & 4 for p in packets) else 1
    head = struct.pack("<8sBBHIhB", b"OpusHead", 1, channels, 0, 48000, 0, 0)
    vendor = b"HomeHub diagnostic"
    tags = b"OpusTags" + struct.pack("<I", len(vendor)) + vendor + struct.pack("<I", 0)
    pages = [ogg_page(head, 0, 0, 2), ogg_page(tags, 1, 0, 0)]
    total = 0
    for i, packet in enumerate(packets):
        total += opus_samples(packet)
        pages.append(ogg_page(packet, i + 2, total, 4 if i == len(packets) - 1 else 0))
    return b"".join(pages)


def decode_direction(items, output, ffmpeg):
    if not items:
        return {"packets": 0, "note": "No audio packets captured; no WAV written."}
    if not isinstance(items, list) or len(items) > MAX_PACKETS:
        raise ValueError("invalid packet list")
    packets, codecs, rates, times = [], set(), set(), []
    size = 0
    for item in items:
        data = base64.b64decode(item["data"], validate=True)
        size += len(data)
        if not data or size > MAX_BYTES:
            raise ValueError("invalid or oversized audio capture")
        packets.append(data)
        codecs.add(item["codec"])
        rates.add(item["sampleRate"])
        at = item["atUs"]
        if not isinstance(at, int) or not 0 <= at < 10_000_000 or (times and at < times[-1]):
            raise ValueError("invalid packet timing")
        times.append(at)
    if len(codecs) != 1:
        raise ValueError("codec changed in capture; split by codec before decoding")
    codec = next(iter(codecs))
    if codec == 4:
        source, args = opus_ogg(packets), ["-f", "ogg"]
    elif codec in (3, 5, 6) and len(rates) == 1 and next(iter(rates)) in (8000, 16000, 48000):
        if codec == 5 and any(len(packet) % 2 for packet in packets):
            raise ValueError("invalid PCM packet length")
        source, args = (
            b"".join(packets),
            ["-f", {3: "alaw", 5: "s16le", 6: "mulaw"}[codec], "-ar", str(next(iter(rates))), "-ac", "1"],
        )
    else:
        raise ValueError("unsupported codec or changed PCM sample rate")
    pcm = subprocess.run(
        [ffmpeg, "-v", "error", "-xerror", *args, "-i", "pipe:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:1"],
        input=source,
        capture_output=True,
        check=True,
        timeout=30,
    ).stdout
    if not pcm or len(pcm) % 2 or len(pcm) > 20 * 48000 * 2:
        raise ValueError("unexpected decoded duration")
    with wave.open(str(output), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(48000)
        wav.writeframes(pcm)
    return {
        "packets": len(packets),
        "codec": codec,
        "bytes": size,
        "firstAtUs": times[0],
        "lastAtUs": times[-1],
        "decodedMs": round(len(pcm) / 96),
        "maxArrivalGapMs": round(max((b - a for a, b in pairwise(times)), default=0) / 1000),
        "file": output.name,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    parser.add_argument("output", type=Path, help="New empty directory for private WAVs")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    if args.capture.stat().st_size > 2 * 1024 * 1024:
        parser.error("capture too large")
    data = json.loads(args.capture.read_text(encoding="utf-8"))
    if data.get("version") != 1 or data.get("frameMs") not in (20, 40):
        parser.error("unsupported capture version")
    args.output.mkdir(parents=True, exist_ok=False)
    summary = {
        "frameMs": data["frameMs"],
        "speakerStartAckUs": data.get("speakerStartAckUs"),
        "speakerStopWrittenUs": data.get("speakerStopWrittenUs"),
        "rxTruncated": data.get("rxTruncated"),
        "txTruncated": data.get("txTruncated"),
        "note": "Packet order only; WAVs are not clock aligned. TX time is write completion, not acoustic playback.",
    }
    for direction in ("rx", "tx"):
        summary[direction] = decode_direction(data.get(direction), args.output / (direction + ".wav"), args.ffmpeg)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()

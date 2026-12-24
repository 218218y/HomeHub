import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { once } from 'node:events';
import { mkdir, readdir, stat, statfs, unlink } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const MiB = 1024 * 1024;
const limits = { size: 256 * MiB, total: 1024 * MiB, reserve: 128 * MiB, captures: 3, files: 12, ttl: 15 * 60000 };
const cacheFile = /^clip-(\d+)-[0-9a-f-]{36}\.mp4$/;
const probe = promisify(execFile);

interface TrackTiming {
  timescale: number;
  firstTick: number;
  endTick: number;
  lastDuration: number;
  samples: number;
  largestGap: number;
}
interface SourceTiming {
  tailEstimated: boolean;
  absolute: boolean;
  videoGaps: number;
  lateVideo: number;
  audioDrops: number;
}
interface MediaTiming {
  version: number;
  video: TrackTiming | null;
  audio: TrackTiming | null;
  source?: SourceTiming;
  compressedMs: number;
  segmentShiftMs: number;
  indexedMs: number;
  ackMs: number | null;
}
// What the native program says it delivered of one recording. The checks below run before any field is used.
export interface ArchiveReport {
  start: number;
  speed: number;
  reason: string;
  firstMs: number;
  lastMs: number;
  videoMs: number;
  maxGapMs: number;
  audioSeen: boolean;
  audioMs: number | null;
  timing?: MediaTiming;
}
interface Packet {
  stream_index: number;
  pts_time: string;
  duration_time: string;
  size: string;
}
interface ArchiveMedia {
  type: string;
  offset: string;
}
export interface ArchiveEntry extends ArchiveMedia {
  key: string;
  file: string;
  bytes: number;
  readers: number;
  timer?: NodeJS.Timeout;
  retired?: boolean;
}
interface Removal {
  bytes: number;
  pending: Promise<boolean> | undefined;
  failed?: boolean;
}

function validTrackTiming(track: TrackTiming | null | undefined) {
  if (track === null) return true;
  return (
    track &&
    (['timescale', 'firstTick', 'endTick', 'lastDuration', 'samples', 'largestGap'] as const).every(
      field => Number.isSafeInteger(track[field]) && track[field] >= 0,
    ) &&
    track.timescale > 0 &&
    track.timescale <= 1000000 &&
    track.samples > 0 &&
    track.lastDuration > 0 &&
    track.endTick > track.firstTick &&
    track.endTick - track.firstTick >= track.lastDuration + track.largestGap
  );
}

function validSourceTiming(source: SourceTiming | null) {
  return (
    source?.tailEstimated === true &&
    typeof source.absolute === 'boolean' &&
    (['videoGaps', 'lateVideo', 'audioDrops'] as const).every(
      field => Number.isSafeInteger(source[field]) && source[field] >= 0,
    )
  );
}

function validMediaTiming(timing: MediaTiming | null) {
  return (
    timing?.version === 1 &&
    validTrackTiming(timing.video) &&
    validTrackTiming(timing.audio) &&
    (timing.source === undefined || validSourceTiming(timing.source)) &&
    (['compressedMs', 'segmentShiftMs'] as const).every(
      field => Number.isSafeInteger(timing[field]) && timing[field] >= 0,
    ) &&
    Number.isInteger(timing.indexedMs) &&
    timing.indexedMs > 0 &&
    timing.indexedMs <= 900000 &&
    (timing.ackMs === null || (Number.isInteger(timing.ackMs) && timing.ackMs > 0 && timing.ackMs <= 900000))
  );
}

export function archiveReport(bytes: Buffer, extended = false) {
  try {
    if (bytes.length > (extended ? 4096 : 1024)) return null;
    const report: ArchiveReport = JSON.parse(bytes.toString());
    if (
      !(['start', 'firstMs', 'lastMs', 'videoMs', 'maxGapMs'] as const).every(
        key => Number.isSafeInteger(report[key]) && report[key] >= 0,
      ) ||
      report.lastMs < report.firstMs ||
      ![1, 4, 16].includes(report.speed) ||
      !['finished', 'continuation', 'clipIncomplete', 'cameraUnavailable'].includes(report.reason) ||
      typeof report.audioSeen !== 'boolean' ||
      !(report.audioMs === null || (Number.isSafeInteger(report.audioMs) && report.audioMs >= 0)) ||
      (report.timing !== undefined && !validMediaTiming(report.timing))
    )
      return null;
    return report;
  } catch {
    return null;
  }
}

// The SD index has whole-second precision. Allow small boundary differences,
// with a tighter allowance for short clips, and reject large interior gaps.
export function coversClip(
  { start, duration }: { start: number; duration: number },
  report: ArchiveReport | null | undefined,
) {
  if (!report || report.start !== start || report.speed !== 1 || report.reason !== 'finished') return false;
  if (
    report.timing?.compressedMs ||
    report.timing?.segmentShiftMs ||
    report.timing?.source?.videoGaps ||
    report.timing?.source?.lateVideo ||
    report.timing?.source?.audioDrops
  )
    return false;
  const expected = duration * 1000;
  const margin = Math.min(1500, Math.max(250, expected * 0.1));
  return (
    report.firstMs + Math.max(0, expected - report.lastMs) <= margin &&
    report.videoMs >= expected - margin &&
    report.videoMs <= expected + margin &&
    report.maxGapMs <= 750 &&
    (report.audioMs === null
      ? !report.audioSeen
      : report.audioMs > 0 && Math.abs(report.audioMs - report.videoMs) <= margin)
  );
}

// Whole-file fallback bypasses the worker mux and has no frame receipt.
// Ask an installed ffprobe to walk the packets of the local file.
export async function probeArchiveFile(file: string, signal: AbortSignal) {
  try {
    const { stdout, stderr } = await probe(
      process.env.CAMERA_FFPROBE || 'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-f',
        'mov',
        '-show_packets',
        '-show_entries',
        'stream=index,codec_type:packet=stream_index,pts_time,duration_time,size',
        '-of',
        'json',
        file,
      ],
      { signal, timeout: 12000, windowsHide: true, maxBuffer: 16 * MiB },
    );
    if (stderr.trim()) return null;
    const { streams, packets }: { streams: { index: number; codec_type: string }[]; packets: Packet[] } =
      JSON.parse(stdout);
    const video = streams.filter(track => track.codec_type === 'video');
    const audio = streams.filter(track => track.codec_type === 'audio');
    if (video.length !== 1 || audio.length > 1) return null;
    const picture = packetCoverage(packets, video[0]!.index);
    const sound = audio.length ? packetCoverage(packets, audio[0]!.index) : null;
    if (!picture || (audio.length && (!sound || sound.maxGapMs > 750))) return null;
    return {
      firstMs: Math.max(0, picture.firstMs),
      lastMs: picture.lastMs,
      videoMs: picture.durationMs,
      maxGapMs: picture.maxGapMs,
      audioMs: sound?.durationMs ?? null,
    };
  } catch {
    return null;
  }
}

function packetCoverage(packets: Packet[], index: number) {
  const ranges = packets
    .filter(packet => packet.stream_index === index)
    .map((packet): [start: number, duration: number, size: number] => {
      const start = Number(packet.pts_time) * 1000;
      const duration = Number(packet.duration_time) * 1000;
      return [start, duration, Number(packet.size)];
    });
  if (
    !ranges.length ||
    ranges.some(
      ([start, duration, size]) =>
        !Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0 || !(size > 0),
    )
  )
    return null;
  ranges.sort(([a], [b]) => a - b);
  const first = ranges[0]![0];
  let end = first,
    covered = 0,
    largestGap = 0;
  for (const [start, duration] of ranges) {
    largestGap = Math.max(largestGap, start - end);
    covered += Math.max(0, start + duration - Math.max(start, end));
    end = Math.max(end, start + duration);
  }
  return {
    firstMs: Math.round(first),
    lastMs: Math.round(end),
    durationMs: Math.round(covered),
    maxGapMs: Math.round(largestGap),
  };
}

// Validate the top-level ISO BMFF box sizes as the bytes arrive. Payloads can
// be many megabytes, so keep at most the bytes of one box header in memory.
export function mp4Boxes() {
  let header = Buffer.alloc(0);
  let remaining = 0;
  let media = false,
    metadata = false,
    brand = false,
    invalid = false;
  return {
    append(chunk: Buffer) {
      while (chunk.length && !invalid) {
        if (remaining) {
          const count = Math.min(remaining, chunk.length);
          remaining -= count;
          chunk = chunk.subarray(count);
          continue;
        }
        const headerSize = header.length >= 8 && header.readUInt32BE(0) === 1 ? 16 : 8;
        const count = Math.min(headerSize - header.length, chunk.length);
        header = Buffer.concat([header, chunk.subarray(0, count)]);
        chunk = chunk.subarray(count);
        if (header.length < headerSize || (headerSize === 8 && header.readUInt32BE(0) === 1)) continue;
        const size = headerSize === 16 ? Number(header.readBigUInt64BE(8)) : header.readUInt32BE(0);
        const type = header.toString('ascii', 4, 8);
        if (!Number.isSafeInteger(size) || size < headerSize || size > limits.size) {
          invalid = true;
          return;
        }
        brand ||= type === 'ftyp' && size >= headerSize + 8;
        metadata ||= type === 'moov' && size > headerSize;
        media ||= type === 'mdat' && size > headerSize;
        remaining = size - headerSize;
        header = Buffer.alloc(0);
      }
    },
    get complete() {
      return !invalid && !header.length && !remaining && brand && metadata && media;
    },
  };
}

export function archiveFiles(
  directory: string,
  { unlinkFile = unlink }: { unlinkFile?: (file: string) => Promise<void> } = {},
) {
  const files = new Map<string, ArchiveEntry>();
  const captures = new Set<() => Promise<boolean>>();
  const readers = new Set<ReadStream>();
  const removals = new Map<string, Removal>();
  let closing = false;
  let active = 0;
  let bytes = 0;
  let initialized: Promise<unknown> | undefined;

  async function attemptRemoval(file: string, removal: Removal) {
    try {
      await unlinkFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        removal.failed = true;
        return false;
      }
    }
    bytes -= removal.bytes;
    removals.delete(file);
    return true;
  }

  function retryRemoval(file: string, removal: Removal) {
    removal.pending ??= attemptRemoval(file, removal).finally(() => {
      removal.pending = undefined;
    });
    return removal.pending;
  }

  function remove(file: string, size: number) {
    const existing = removals.get(file);
    if (existing) return existing.pending;
    const removal: Removal = { bytes: size, pending: undefined };
    removals.set(file, removal);
    return retryRemoval(file, removal);
  }
  function drop(entry: ArchiveEntry) {
    if (files.get(entry.key) === entry) files.delete(entry.key);
    clearTimeout(entry.timer);
    if (entry.readers) entry.retired = true;
    else return retire(entry);
  }

  function retire(entry: ArchiveEntry) {
    return remove(entry.file, entry.bytes);
  }

  async function sweep() {
    for (const [file, removal] of [...removals]) await retryRemoval(file, removal);
    for (const item of await readdir(directory).catch(() => [])) {
      const owner = cacheFile.exec(item);
      if (!owner) continue;
      const file = path.join(directory, item);
      if (removals.has(file)) continue;
      const info = await stat(file).catch(() => null);
      if (!info?.isFile() || Date.now() - info.mtimeMs <= 3 * limits.ttl) continue;
      // Skip files belonging to any live process, including a paused reader.
      try {
        process.kill(Number(owner[1]), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          bytes += info.size;
          await remove(file, info.size);
        }
      }
    }
  }
  let sweeping: Promise<void> | undefined;
  const sweepLater = () => {
    sweeping ??= sweep()
      .catch(() => {})
      .finally(() => {
        sweeping = undefined;
      });
  };
  sweepLater();
  const timer = setInterval(sweepLater, limits.ttl).unref();

  async function begin(key: string) {
    if (closing || active >= limits.captures || removals.size >= limits.files) return null;
    active++;
    try {
      initialized ??= mkdir(directory, { recursive: true, mode: 0o700 });
      await initialized;
      const disk = await statfs(directory);
      if (closing || disk.bavail * disk.bsize < limits.size * active + limits.reserve) {
        active--;
        return null;
      }
    } catch {
      initialized = undefined;
      active--;
      return null;
    }
    const file = path.join(directory, 'clip-' + process.pid + '-' + randomUUID() + '.mp4');
    const writer = createWriteStream(file, { flags: 'wx', mode: 0o600, highWaterMark: MiB });
    const closed = finished(writer, { cleanup: true }).then(
      () => true,
      () => false,
    );
    const boxes = mp4Boxes();
    let length = 0;
    let settlement: Promise<boolean> | undefined;
    let failed = false;
    writer.once('error', () => {
      failed = true;
    });
    function stop(): undefined {
      failed = true;
      writer.destroy();
    }
    const settle = (meta?: ArchiveMedia, verify?: (file: string) => Promise<unknown>) =>
      (settlement ??= finishCapture(meta, verify));
    async function finishCapture(meta?: ArchiveMedia, verify?: (file: string) => Promise<unknown>) {
      if (!meta || !boxes.complete || failed) stop();
      else writer.end();
      let retained = false;
      try {
        if (!(await closed) || failed || (verify && !(await verify(file))) || closing) return false;
        if (files.has(key)) return true;
        while (bytes + length > limits.total || files.size + removals.size >= limits.files) {
          const expired = [...files.values()].find(entry => !entry.readers);
          if (!expired) return false;
          if (!(await drop(expired)) || closing) return false;
        }
        if (files.has(key)) return true;
        const entry: ArchiveEntry = { ...meta!, key, file, bytes: length, readers: 0 };
        entry.timer = setTimeout(() => drop(entry), limits.ttl).unref();
        files.set(key, entry);
        bytes += length;
        retained = true;
        return true;
      } finally {
        if (!retained) {
          bytes += length;
          await remove(file, length);
        }
        captures.delete(discard);
        active--;
      }
    }
    const discard = () => settle();
    captures.add(discard);
    return {
      append(part: Buffer, signal?: AbortSignal): Promise<unknown> | undefined {
        signal?.throwIfAborted();
        if (failed || settlement) return;
        if (length + part.length > limits.size || writer.writableLength + part.length > 4 * MiB) return stop();
        length += part.length;
        boxes.append(part);
        writer.write(part);
        if (signal && writer.writableNeedDrain) {
          return once(writer, 'drain', { signal }).catch(() => {
            stop();
            signal.throwIfAborted();
          });
        }
      },
      commit: settle,
      discard,
    };
  }

  function read(entry: ArchiveEntry, start: number, end: number) {
    entry.readers++;
    const stream = createReadStream(entry.file, { start, end });
    readers.add(stream);
    stream.once('close', () => {
      readers.delete(stream);
      if (--entry.readers === 0 && entry.retired) void retire(entry);
    });
    return stream;
  }

  async function close() {
    closing = true;
    clearInterval(timer);
    const drained = [...readers].map(stream => finished(stream, { cleanup: true }).catch(() => {}));
    for (const stream of readers) stream.destroy();
    for (const entry of files.values()) void drop(entry);
    await Promise.all([...drained, sweeping, ...[...captures].map(discard => discard())]);
    await Promise.all([...removals].map(([file, removal]) => retryRemoval(file, removal)));
  }

  function health() {
    let failedDeletions = 0;
    let failedDeletionBytes = 0;
    for (const removal of removals.values()) {
      if (!removal.failed) continue;
      failedDeletions++;
      failedDeletionBytes += removal.bytes;
    }
    return { failedDeletions, failedDeletionBytes, bytes };
  }

  return { begin, get: (key: string) => files.get(key), read, close, health };
}

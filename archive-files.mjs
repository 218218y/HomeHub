import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, statfs, unlink } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import path from 'node:path';

const MiB = 1024 * 1024;
const limits = { size: 256 * MiB, total: 1024 * MiB, reserve: 128 * MiB, captures: 3, files: 12, ttl: 15 * 60000 };
const cacheFile = /^clip-\d+-[0-9a-f-]{36}\.mp4$/;

// Validate the top-level ISO BMFF box sizes as the bytes arrive. Payloads can
// be many megabytes, so keep at most the bytes of one box header in memory.
export function mp4Boxes() {
  let header = Buffer.alloc(0);
  let remaining = 0;
  let media = false, metadata = false, brand = false, invalid = false;
  return {
    append(chunk) {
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
    get complete() { return !invalid && !header.length && !remaining && brand && metadata && media; },
  };
}

export function archiveFiles(directory) {
  const files = new Map();
  let active = 0;
  let bytes = 0;
  let initialized;

  const remove = file => unlink(file).catch(() => {});
  function drop(entry) {
    if (files.get(entry.key) === entry) files.delete(entry.key);
    clearTimeout(entry.timer);
    bytes -= entry.bytes;
    if (entry.readers) entry.retired = true;
    else void remove(entry.file);
  }

  async function sweep() {
    for (const item of await readdir(directory).catch(() => [])) {
      if (!cacheFile.test(item)) continue;
      const file = path.join(directory, item);
      const info = await stat(file).catch(() => null);
      // Leave other Camera Hub instances' active or recently saved clips alone.
      if (info?.isFile() && Date.now() - info.mtimeMs > 3 * limits.ttl) await remove(file);
    }
  }
  const sweepLater = () => void sweep().catch(() => {});
  sweepLater();
  setInterval(sweepLater, limits.ttl).unref();

  async function begin(key) {
    if (active >= limits.captures) return null;
    active++;
    try {
      initialized ??= mkdir(directory, { recursive: true, mode: 0o700 });
      await initialized;
      const disk = await statfs(directory);
      if (disk.bavail * disk.bsize < limits.size * active + limits.reserve) {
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
    const closed = finished(writer, { cleanup: true }).then(() => true, () => false);
    const boxes = mp4Boxes();
    let length = 0;
    let settled = false;
    let failed = false;
    writer.once('error', () => { failed = true; });
    function stop() {
      failed = true;
      writer.destroy();
    }
    async function settle(meta) {
      if (settled) return false;
      settled = true;
      if (!meta || !boxes.complete || failed) stop();
      else writer.end();
      const saved = await closed;
      active--;
      if (!saved || failed) {
        await remove(file);
        return false;
      }
      const current = files.get(key);
      if (current) drop(current);
      while (files.size && (bytes + length > limits.total || files.size >= limits.files)) {
        drop(files.values().next().value);
      }
      const entry = { ...meta, key, file, bytes: length, readers: 0 };
      entry.timer = setTimeout(() => drop(entry), limits.ttl).unref();
      files.set(key, entry);
      bytes += length;
      return true;
    }
    return {
      append(part) {
        if (failed || settled) return;
        if (length + part.length > limits.size || writer.writableLength + part.length > 4 * MiB) return stop();
        length += part.length;
        boxes.append(part);
        writer.write(part);
      },
      commit: settle,
      discard: () => settle(),
    };
  }

  function read(entry, start, end) {
    entry.readers++;
    const stream = createReadStream(entry.file, { start, end });
    stream.once('close', () => {
      if (--entry.readers === 0 && entry.retired) void remove(entry.file);
    });
    return stream;
  }

  return { begin, get: key => files.get(key), read };
}

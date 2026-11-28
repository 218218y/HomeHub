import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { DeviceError, videoType } from './device-protocol.mts';
import { timeZone } from './recording-catalog.mts';

export function archiveOutput(res, headers, framed, receipt) {
  let offset = '0';
  let format;
  function packet(kind, bytes = Buffer.alloc(0)) {
    const prefix = Buffer.alloc(5);
    prefix[0] = kind.charCodeAt(0);
    prefix.writeUInt32BE(bytes.length, 1);
    res.cork();
    res.write(prefix);
    if (bytes.length) res.write(bytes);
    res.uncork();
  }
  return {
    response: res,
    get offset() { return offset; },
    get type() { return format; },
    format(line, requestedEnd, openMs) {
      const [type, firstFrame = '0', declaredEnd, speed] = line.split('\t');
      if (!videoType.test(type) || res.headersSent) throw new DeviceError('clipIncomplete');
      format = type;
      offset = /^\d{1,6}$/.test(firstFrame) ? firstFrame : '0';
      const runEnd = /^\d{1,10}$/.test(declaredEnd ?? '') && Number(declaredEnd) <= requestedEnd ? declaredEnd : null;
      const timing = { ...headers, 'X-Camera-Start-Offset': offset,
        ...(Number.isFinite(openMs) ? { 'Server-Timing': 'camera-open;dur=' + Math.round(openMs) } : {}),
        ...(/^(4|16)$/.test(speed) ? { 'X-Camera-Media-Speed': speed } : {}),
        ...(runEnd ? { 'X-Camera-Run-End': runEnd } : {}) };
      res.writeHead(200, framed ? { ...timing, 'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': type }
        : { ...timing, 'Content-Type': type });
      res.flushHeaders();
    },
    media(bytes, signal) {
      if (!bytes.length) return;
      if (framed) packet('M', bytes);
      else res.write(bytes);
      // Uncork may already have drained a write which initially returned false.
      if (res.writableNeedDrain) return once(res, 'drain', { signal });
    },
    report(value) {
      if (framed && value && res.headersSent && !res.destroyed) packet('A', Buffer.from(JSON.stringify(value)));
    },
    end(error, next, downloadable) {
      if (res.destroyed || res.writableEnded) return;
      if (framed) {
        if (error) packet('E', Buffer.from(error));
        else {
          if (downloadable && receipt) packet('D');
          packet('X', next ? Buffer.from(String(next)) : undefined);
        }
      } else if (error) return res.destroy();
      res.end();
    },
  };
}

export function archiveRun(index, clip) {
  const following = [];
  let end = clip.start + clip.duration;
  if (clip.duration > 300) return { following, end };
  const position = index.ordered.findIndex(entry => entry.start === clip.start);
  for (let i = position + 1; i < index.ordered.length; i++) {
    const next = index.ordered[i];
    const nextEnd = next.start + next.duration;
    // Start times and clip lengths are integer seconds in the card index.
    if (Math.abs(next.start - end) > 1 || nextEnd <= end || nextEnd - clip.start > 300) break;
    following.push(next);
    end = nextEnd;
  }
  return { following, end };
}

export async function writeMedia(res, req, files, entry, start, name, headers, download, signal) {
  let from = 0;
  let to = entry.bytes - 1;
  const range = req.headers.range;
  if (range) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (match?.[1]) {
      from = Number(match[1]);
      to = match[2] ? Math.min(to, Number(match[2])) : to;
    } else if (match?.[2] && Number(match[2]) > 0) {
      from = Math.max(entry.bytes - Number(match[2]), 0);
    } else from = entry.bytes;
    if (from >= entry.bytes || to < from) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + entry.bytes }).end();
      return;
    }
  }
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' })
    .format(new Date(start * 1000)).replaceAll(':', '-').replace(' ', '_');
  const title = Array.from(name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')).slice(0, 80).join('').toWellFormed();
  const filename = encodeURIComponent(title + '_' + stamp + '.mp4').replaceAll("'", '%27');
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Type': download ? 'video/mp4' : entry.type,
    'Accept-Ranges': 'bytes',
    'Content-Length': to - from + 1,
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="camera-' + start + '.mp4"; filename*=UTF-8\'\'' + filename,
    'X-Camera-Start-Offset': entry.offset,
    'X-Camera-Download': '1',
    ...(range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + entry.bytes }),
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(files.read(entry, from, to), res, { signal });
}

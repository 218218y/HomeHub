import { pipeline } from 'node:stream/promises';
import { addAbortListener } from 'node:events';
import { DeviceError, videoType } from './device-protocol.mts';
import { timeZone } from './recording-catalog.mts';

// A write callback follows the bytes, including when HTTP flushes a corked
// write without emitting drain. Wait for that callback or a closed sink.
function writeFrame(res, bytes, signal) {
  signal?.throwIfAborted();
  if (res.destroyed || res.writableEnded) throw new DeviceError('cameraUnavailable');
  return new Promise((resolve, reject) => {
    const close = () => finish(new DeviceError('cameraUnavailable'));
    const abort = signal && addAbortListener(signal, () => finish(signal.reason));
    function finish(error) {
      res.removeListener('close', close);
      abort?.[Symbol.dispose]();
      if (error) reject(error);
      else resolve();
    }
    res.once('close', close);
    try { res.write(bytes, finish); }
    catch (error) { finish(error); }
  });
}

export function archiveOutput(res, headers, framed, receipt) {
  let offset = '0';
  let format;
  function packet(kind, bytes = Buffer.alloc(0)) {
    const frame = Buffer.allocUnsafe(5 + bytes.length);
    frame[0] = kind.charCodeAt(0);
    frame.writeUInt32BE(bytes.length, 1);
    bytes.copy(frame, 5);
    return frame;
  }
  return {
    response: res,
    get offset() { return offset; },
    get type() { return format; },
    format(line, requestedEnd, openMs, nextWindow) {
      const [type, firstFrame = '0', declaredEnd, speed] = line.split('\t');
      if (!videoType.test(type) || res.headersSent) throw new DeviceError('clipIncomplete');
      format = type;
      offset = /^\d{1,6}$/.test(firstFrame) ? firstFrame : '0';
      const runEnd = /^\d{1,10}$/.test(declaredEnd ?? '') && Number(declaredEnd) <= requestedEnd ? declaredEnd : null;
      const window = framed && type !== 'video/mp4' && nextWindow?.(runEnd ? Number(runEnd) : undefined);
      const timing = { ...headers, 'X-Camera-Start-Offset': offset,
        ...(Number.isFinite(openMs) ? { 'Server-Timing': 'camera-open;dur=' + Math.round(openMs) } : {}),
        ...(/^(4|16)$/.test(speed) ? { 'X-Camera-Media-Speed': speed } : {}),
        ...(runEnd ? { 'X-Camera-Run-End': runEnd } : {}),
        ...(window ? { 'X-Camera-Next-Window': '1:' + window.start + ':' + window.duration } : {}) };
      res.writeHead(200, framed ? { ...timing, 'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': type }
        : { ...timing, 'Content-Type': type });
      res.flushHeaders();
    },
    media(bytes, signal) {
      if (!bytes.length) return;
      return writeFrame(res, framed ? packet('M', bytes) : bytes, signal);
    },
    report(value) {
      if (framed && value && res.headersSent && !res.destroyed) res.write(packet('A', Buffer.from(JSON.stringify(value))));
    },
    end(error, next, downloadable) {
      if (res.destroyed || res.writableEnded) return;
      if (framed) {
        if (error) res.write(packet('E', Buffer.from(error)));
        else {
          if (downloadable && receipt) res.write(packet('D'));
          res.write(packet('X', next ? Buffer.from(String(next)) : undefined));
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

// Require an exact indexed successor. The legacy playback path still handles
// rounded or uncertain boundaries without appending them to the same clock.
export function nextArchiveWindow(index, end) {
  const next = index.starts.get(end);
  if (!next || index.partial) return;
  const position = index.ordered.indexOf(next);
  const previous = index.ordered[position - 1];
  if (previous && previous.start + previous.duration === end) return next;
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

import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { archiveFiles, ArchiveEntry, ArchiveReport } from './archive-files.mts';
import { DeviceError, videoType } from './device-protocol.mts';
import type { Reply } from './device-request.mts';
import { timeZone, type Clip, type RecordingIndex } from './recording-catalog.mts';

type Run = ReturnType<typeof archiveRun>;
type EndType = 'absent' | 'valid' | 'invalid';
// Whether the page may ask for the clip after this one, and why.
interface WindowDecision {
  reason: string;
  catalogue?: string;
  boundaryMs?: number;
  next?: Clip & { provisional?: boolean };
}
interface FormatOptions {
  run?: Run | null;
  openMs?: number | undefined;
  planWindow?: ((declaredEnd: number | null, endType: EndType) => WindowDecision) | undefined;
  trace?: { started: number; queuedMs?: number } | null | undefined;
  recordingGeneration?: string | undefined;
  clientRate?: boolean;
}

// A write callback follows the bytes, including when HTTP flushes a corked
// write without emitting drain. Wait for that callback or a closed sink.
function writeFrame(res: Reply, bytes: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (res.destroyed || res.writableEnded) throw new DeviceError('cameraUnavailable');
  return new Promise<void>((resolve, reject) => {
    const close = () => finish(new DeviceError('cameraUnavailable'));
    const abort = signal && addAbortListener(signal, () => finish(signal.reason));
    function finish(error?: Error | null) {
      res.removeListener('close', close);
      abort?.[Symbol.dispose]();
      if (error) reject(error);
      else resolve();
    }
    res.once('close', close);
    try {
      res.write(bytes, finish);
    } catch (error) {
      finish(error as Error);
    }
  });
}

export function archiveOutput(res: Reply, headers: OutgoingHttpHeaders, framed: boolean, receipt: boolean) {
  let offset = '0';
  let format: string | undefined;
  function packet(kind: string, bytes: Buffer = Buffer.alloc(0)) {
    const frame = Buffer.allocUnsafe(5 + bytes.length);
    frame[0] = kind.charCodeAt(0);
    frame.writeUInt32BE(bytes.length, 1);
    bytes.copy(frame, 5);
    return frame;
  }
  return {
    response: res,
    get offset() {
      return offset;
    },
    get type() {
      return format;
    },
    format(
      line: string,
      { run, openMs, planWindow, trace, recordingGeneration, clientRate = false }: FormatOptions = {},
    ) {
      const fields = line.split('\t');
      const scanFour = fields.at(-1) === 'scan-four';
      if (scanFour) fields.pop();
      const absoluteClock = fields.length >= 3 && fields.at(-1) === 'source-clock-absolute';
      if (absoluteClock) fields.pop();
      const nativeWindow = absoluteClock && fields.at(-1) === 'native-window';
      if (nativeWindow) fields.pop();
      const mediaTrial = nativeWindow && fields.at(-1) === 'validated-media-trial';
      if (mediaTrial) fields.pop();
      const [type = '', firstFrame = '0', declaredEnd, speed = ''] = fields;
      if (!videoType.test(type) || res.headersSent) throw new DeviceError('clipIncomplete');
      format = type;
      offset = /^\d{1,6}$/.test(firstFrame) ? firstFrame : '0';
      const declared = Number(declaredEnd);
      const endType: EndType =
        declaredEnd === undefined
          ? 'absent'
          : /^\d{1,10}$/.test(declaredEnd) && run && declared >= run.clipEnd && declared <= run.end
            ? 'valid'
            : 'invalid';
      const runEnd = endType === 'valid' ? declared : null;
      const nativeBorders =
        trace && framed && nativeWindow && run && runEnd && runEnd > run.clipEnd
          ? run.following.filter(clip => clip.start < runEnd).map(clip => clip.start - run.clip.start)
          : [];
      const decision: WindowDecision = !framed
        ? { reason: 'unframed' }
        : type === 'video/mp4'
          ? { reason: 'whole-file' }
          : (planWindow?.(runEnd, endType) ?? { reason: 'not-requested' });
      const window = decision.next;
      const diagnostic =
        trace &&
        JSON.stringify({
          id: randomUUID(),
          reason: decision.reason,
          catalogue: decision.catalogue,
          boundaryMs: decision.boundaryMs,
          declaredEnd: endType,
          queuedMs: trace.queuedMs,
          formatMs: Math.round(performance.now() - trace.started),
        });
      const timing = {
        ...headers,
        'X-Camera-Start-Offset': offset,
        ...(recordingGeneration ? { 'X-Camera-Recording-Source': recordingGeneration } : {}),
        ...(Number.isFinite(openMs) ? { 'Server-Timing': 'camera-open;dur=' + Math.round(openMs!) } : {}),
        ...(/^(4|16)$/.test(speed) ? { 'X-Camera-Media-Speed': speed } : {}),
        ...(framed && clientRate && !scanFour && !/^(4|16)$/.test(speed) ? { 'X-Camera-Rate-Mode': 'client' } : {}),
        ...(runEnd ? { 'X-Camera-Run-End': String(runEnd) } : {}),
        ...(scanFour && framed && runEnd ? { 'X-Camera-Native-Scan': '4' } : {}),
        ...(absoluteClock ? { 'X-Camera-Source-Clock': 'absolute' } : {}),
        ...(mediaTrial && framed ? { 'X-Camera-Archive-Media-Trial': '1' } : {}),
        ...(nativeBorders.length ? { 'X-Camera-Native-Borders': nativeBorders.join(',') } : {}),
        ...(diagnostic ? { 'X-Camera-Archive-Decision': diagnostic } : {}),
        ...(diagnostic && framed ? { 'X-Camera-Archive-Receipt-Version': '2' } : {}),
        ...(window
          ? { 'X-Camera-Next-Window': (window.provisional ? '2:' : '1:') + window.start + ':' + window.duration }
          : {}),
      };
      res.writeHead(
        200,
        framed
          ? { ...timing, 'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': type }
          : { ...timing, 'Content-Type': type },
      );
      res.flushHeaders();
    },
    media(bytes: Buffer, signal?: AbortSignal) {
      if (!bytes.length) return;
      return writeFrame(res, framed ? packet('M', bytes) : bytes, signal);
    },
    report(value: ArchiveReport | null | undefined) {
      if (framed && value && res.headersSent && !res.destroyed)
        res.write(packet('A', Buffer.from(JSON.stringify(value))));
    },
    end(error?: string, next?: number | null, downloadable?: unknown) {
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

export function archiveRun(index: RecordingIndex, clip: Clip, limit = 300) {
  const following: Clip[] = [];
  const clipEnd = clip.start + clip.duration;
  let end = clipEnd;
  if (clip.duration > limit) return { clip, clipEnd, following, end };
  const position = index.ordered.findIndex(entry => entry.start === clip.start);
  for (let i = position + 1; i < index.ordered.length; i++) {
    const next = index.ordered[i]!;
    const nextEnd = next.start + next.duration;
    // Start times and clip lengths are integer seconds in the card index.
    if (Math.abs(next.start - end) > 1 || nextEnd <= end || nextEnd - clip.start > limit) break;
    following.push(next);
    end = nextEnd;
  }
  return { clip, clipEnd, following, end };
}

// An indexed boundary can offer work. Receipts and decoded ranges determine
// whether the browser can append that work to its current source.
export function planArchiveWindow(
  index: RecordingIndex,
  run: Run | null,
  {
    rolling,
    speed,
    declaredEnd,
    endType,
  }: { rolling: boolean; speed: number; declaredEnd?: number | null; endType?: EndType },
): WindowDecision {
  const catalogue = index.stale ? 'stale' : index.partial ? 'partial' : 'complete';
  if (!rolling) return { reason: 'disabled', catalogue };
  if (!run) return { reason: 'not-continuous', catalogue };
  if (speed !== 1) return { reason: 'scan', catalogue };
  if (endType === 'invalid') return { reason: 'invalid-end', catalogue };
  const end = declaredEnd ?? run.clipEnd;
  const last = end === run.clipEnd ? run.clip : run.following.find(clip => clip.start + clip.duration === end);
  const position = last ? index.ordered.indexOf(last) : -1;
  if (!last || position < 0) return { reason: 'predecessor-missing', catalogue };
  const next = index.ordered[position + 1];
  if (!next) return { reason: 'last-indexed-clip', catalogue };
  const boundaryMs = (next.start - end) * 1000;
  if (last.start + last.duration !== end) return { reason: 'predecessor-end', catalogue, boundaryMs };
  if (boundaryMs !== 0)
    return {
      reason:
        boundaryMs === 1000
          ? 'one-second-gap'
          : boundaryMs === -1000
            ? 'one-second-overlap'
            : boundaryMs > 0
              ? 'catalogue-gap'
              : 'catalogue-overlap',
      catalogue,
      boundaryMs,
    };
  // A damaged row elsewhere in the card does not prove or disprove this
  // boundary. Require a complete, verified read on each side of it.
  if (index.partial)
    return { reason: 'partial-candidate', catalogue, boundaryMs, next: { ...next, provisional: true } };
  return { reason: 'offered', catalogue, boundaryMs, next };
}

export async function writeMedia(
  res: Reply,
  req: IncomingMessage,
  files: Pick<ReturnType<typeof archiveFiles>, 'read'>,
  entry: ArchiveEntry,
  start: number,
  name: string,
  headers: OutgoingHttpHeaders,
  download: boolean,
  signal: AbortSignal,
) {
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
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + entry.bytes });
      res.end();
      return;
    }
  }
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' })
    .format(new Date(start * 1000))
    .replaceAll(':', '-')
    .replace(' ', '_');
  const title = Array.from(name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_'))
    .slice(0, 80)
    .join('')
    .toWellFormed();
  const filename = encodeURIComponent(title + '_' + stamp + '.mp4').replaceAll("'", '%27');
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Type': download ? 'video/mp4' : entry.type,
    'Accept-Ranges': 'bytes',
    'Content-Length': to - from + 1,
    'Content-Disposition':
      (download ? 'attachment' : 'inline') + '; filename="camera-' + start + ".mp4\"; filename*=UTF-8''" + filename,
    'X-Camera-Start-Offset': entry.offset,
    'X-Camera-Download': '1',
    ...(range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + entry.bytes }),
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(files.read(entry, from, to), res, { signal });
}

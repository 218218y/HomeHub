import { randomUUID } from 'node:crypto';

const maxFrame = 4 * 1024 * 1024;

function incomplete() {
  return new Error('The camera sent an incomplete archive stream.');
}

// Yield only media from Camera Hub's framed archive response. A transport EOF
// alone cannot distinguish a finished read from a broken upstream connection.
export async function* recordingMedia(body, result) {
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let packet, length, position;
  for await (const input of body) {
    const chunk = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    for (let cursor = 0; cursor < chunk.length;) {
      if (result.terminal) throw incomplete();
      if (headerBytes < 5) {
        const count = Math.min(5 - headerBytes, chunk.length - cursor);
        chunk.copy(header, headerBytes, cursor, cursor + count);
        headerBytes += count;
        cursor += count;
        if (headerBytes < 5) break;
        length = header.readUInt32BE(1);
        const kind = header[0];
        if (length > maxFrame || (kind !== 77 && length > 1024)) throw incomplete();
        packet = Buffer.allocUnsafe(length);
        position = 0;
      }
      const count = Math.min(length - position, chunk.length - cursor);
      chunk.copy(packet, position, cursor, cursor + count);
      position += count;
      cursor += count;
      if (position !== length) continue;
      switch (header[0]) {
        case 77: // Media
          if (!length) throw incomplete();
          result.inputBytes += length;
          yield packet;
          break;
        case 65: // Source receipt
          if (!length || result.receipt) throw incomplete();
          result.receipt = JSON.parse(packet.toString('utf8'));
          if (!result.receipt || typeof result.receipt !== 'object' || Array.isArray(result.receipt)) throw incomplete();
          break;
        case 88: { // Verified producer terminal, optionally with catalogue continuation.
          const value = packet.toString('ascii');
          if (!result.inputBytes || (length && (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 0xffffffff))) throw incomplete();
          result.next = length ? Number(value) : null;
          result.terminal = 'complete';
          break;
        }
        case 69:
          result.terminal = 'producer-error';
          throw incomplete();
        default:
          throw incomplete();
      }
      headerBytes = 0;
    }
  }
  if (headerBytes || result.terminal !== 'complete') throw incomplete();
}

export async function openRecording({ port, channel, at, signal, longToken }) {
  const origin = 'http://127.0.0.1:' + port;
  const request = async (path, limits = signal, headers) => {
    const response = await fetch(origin + path, { redirect: 'error', signal: limits, headers });
    if (response.ok) return response;
    await response.body?.cancel();
    throw new Error('Camera Hub rejected an archive request (' + response.status + ').');
  };
  const cameras = (await (await request('/api/cameras', AbortSignal.any([signal, AbortSignal.timeout(8000)]))).json()).cameras;
  const id = cameras?.[channel - 1]?.id;
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new Error('This camera channel is unavailable.');
  const consumer = new AbortController();
  const active = AbortSignal.any([signal, consumer.signal]);
  const owner = randomUUID();
  const device = '/api/devices/' + id;
  try {
    const session = await request(device + '/session?mode=archive&view=' + owner, active);
    // This request remains open while the same owner queries and plays the card.
    const closed = (async () => {
      try { for await (const _ of session.body) { /* The archive session has no media payload. */ } }
      catch { /* The media request observes the same cancellation below. */ }
      finally { consumer.abort(); }
    })();
    const archive = device + '/archive';
    const entry = (await (await request(archive + '?at=' + Math.floor(at / 1000) + '&view=' + owner, active)).json()).match;
    if (!entry || !Number.isSafeInteger(entry.start) || entry.start < 1 || entry.start > 0xffffffff ||
        !Number.isSafeInteger(entry.duration) || entry.duration < 1 || entry.duration > 900 ||
        at < entry.start * 1000 || at >= (entry.start + entry.duration) * 1000) {
      throw new Error('The selected time has no verified catalogue entry.');
    }
    const offset = at - entry.start * 1000;
    const query = new URLSearchParams({ view: owner, stream: '1', continuous: '1', offset: String(offset) });
    const response = await request(archive + '/' + entry.start + '?' + query, active,
      { 'x-camera-archive-trace': '1', ...(longToken && { 'x-camera-archive-long-native': longToken }) });
    if (!response.body || !/^video\/mp4(?:$|;)/i.test(response.headers.get('x-camera-video-type') ?? '')) {
      await response.body?.cancel();
      throw new Error('Unexpected camera media format.');
    }
    const outcome = { inputBytes: 0, terminal: null, next: null, receipt: null };
    const startHeader = response.headers.get('x-camera-start-offset');
    const endHeader = response.headers.get('x-camera-run-end');
    const borders = (response.headers.get('x-camera-native-borders') ?? '').split(',').filter(value => /^\d{1,3}$/.test(value)).map(Number);
    return {
      outcome, media: recordingMedia(response.body, outcome), signal: active,
      timing: { requestedOffsetMs: offset, sourceClockAbsolute: response.headers.get('x-camera-source-clock') === 'absolute',
        firstSourceOffsetMs: /^\d{1,6}$/.test(startHeader ?? '') ? Number(startHeader) : null,
        runDurationMs: /^\d{1,10}$/.test(endHeader ?? '') && Number(endHeader) > entry.start
          ? (Number(endHeader) - entry.start) * 1000 : null,
        indexedBorderOffsetsMs: borders.map(seconds => seconds * 1000) },
      async close() { consumer.abort(); await closed; },
    };
  } catch (error) {
    consumer.abort();
    throw error;
  }
}

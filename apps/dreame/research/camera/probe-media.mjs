import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const formats = new Map([
  ['video/mp2t', 'mpegts'],
  ['video/x-flv', 'flv'],
]);

async function decodeFrames(ffmpeg, body, format, signal, started) {
  const decoder = spawn(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'pipe',
      '-probesize',
      '262144',
      '-analyzeduration',
      '1000000',
      '-f',
      format,
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-an',
      '-fps_mode',
      'passthrough',
      '-threads:v',
      '1',
      '-frames:v',
      '2',
      '-f',
      'framehash',
      '-flush_packets',
      '1',
      'pipe:1',
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal },
  );
  const closed = new Promise(resolve => {
    decoder.on('error', () => {}); // `close` follows errors, including abort and spawn failure.
    decoder.once('close', resolve);
  });
  const input = Readable.fromWeb(body);
  const feed = pipeline(input, decoder.stdin, { signal }).catch(() => {});
  const progress = createInterface({ input: decoder.stdout });
  let frames = 0;
  let firstFrameMs = null;
  progress.on('line', line => {
    if (!/^0,\s*-?\d+,\s*-?\d+,\s*\d+,\s*[1-9]\d*,\s*[0-9a-f]{64}$/.test(line)) return;
    frames++;
    if (frames === 1) firstFrameMs = Math.round(performance.now() - started);
  });
  const code = await closed;
  input.destroy();
  await feed;
  progress.close();
  return { frames, firstFrameMs, status: code === 0 && frames === 2 ? 'decoded' : 'incomplete' };
}

export async function probeMedia({ ffmpeg, adapter, seconds, cancel }) {
  const base = new URL(adapter);
  if (
    !isAbsolute(ffmpeg) ||
    !['127.0.0.1', '[::1]'].includes(base.hostname) ||
    base.protocol !== 'http:' ||
    base.href !== `${base.origin}/` ||
    !base.port ||
    !Number.isInteger(seconds) ||
    seconds < 2 ||
    seconds > 60
  )
    throw new Error('usage');
  await access(ffmpeg);

  const deadline = AbortSignal.timeout(seconds * 1000);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  signal.throwIfAborted();
  const session = `${base.origin}/sessions/${randomUUID()}`;
  const started = performance.now();
  const report = { opened: false, status: 'openFailed', frames: 0, firstFrameMs: null, close: 'unconfirmed' };
  try {
    // The ID is known before POST so cleanup can also cover a lost response.
    const open = await fetch(session, {
      method: 'POST',
      body: JSON.stringify({ expiresInSeconds: seconds + 5 }),
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal,
    });
    await open.body?.cancel();
    if (open.status !== 201) return report;
    report.opened = true;
    report.status = 'sourceFailed';
    const media = await fetch(`${session}/video`, { redirect: 'error', signal });
    const format = formats.get(media.headers.get('content-type')?.split(';')[0].trim().toLowerCase());
    if (media.status !== 200 || !format || !media.body) {
      await media.body?.cancel();
      return report;
    }
    Object.assign(report, await decodeFrames(ffmpeg, media.body, format, signal, started));
  } catch {
    // No decoder or adapter error body enters the report.
  } finally {
    if (signal.aborted) report.status = cancel?.aborted ? 'cancelled' : 'timedOut';
    try {
      const close = await fetch(session, {
        method: 'DELETE',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      // 204 is reserved for an adapter with positive device-side evidence.
      if (close.status === 204) report.close = 'confirmedByAdapter';
      await close.body?.cancel();
    } catch {
      // The adapter's lease is the fallback if cleanup cannot reach it.
    }
  }
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [ffmpeg, adapter, seconds = '20'] = process.argv.slice(2);
  const user = new AbortController();
  const stop = () => user.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const result = await probeMedia({ ffmpeg, adapter, seconds: Number(seconds), cancel: user.signal });
    console.log(JSON.stringify(result));
    if (result.status !== 'decoded' || result.close !== 'confirmedByAdapter') process.exitCode = 1;
  } catch {
    console.error('Usage: node probe-media.mjs <absolute ffmpeg> <http://127.0.0.1:port> [seconds 2-60]');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

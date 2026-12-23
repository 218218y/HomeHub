import { spawn } from 'node:child_process';

// Strip private media from the worker report before it can be printed. The
// explicit lab option sends it only to a local decoder over stdin, never disk.
export function takeQualityCapture(report) {
  const capture = report?.rawHEVC;
  if (report) delete report.rawHEVC;
  if (!capture) return null;
  const { data, frames, truncated } = capture;
  if (!Number.isSafeInteger(frames) || frames < 0 || frames > 240 || typeof truncated !== 'boolean')
    throw new Error('Invalid HEVC capture metadata');
  if (frames === 0 && data === undefined) return { bytes: Buffer.alloc(0), frames, truncated };
  if (typeof data !== 'string' || data.length > Math.ceil((8 * 1024 * 1024) / 3) * 4 || frames === 0)
    throw new Error('Invalid HEVC capture size');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > 8 * 1024 * 1024 || bytes.toString('base64') !== data)
    throw new Error('Invalid HEVC capture data');
  return { bytes, frames, truncated };
}

export async function decodeQualityCapture(ffmpeg, capture, signal) {
  if (!capture?.bytes.length)
    return { status: 'no-hevc', capturedFrames: 0, capturedBytes: 0, truncated: capture?.truncated ?? false };
  signal?.throwIfAborted();
  const summary = { capturedFrames: capture.frames, capturedBytes: capture.bytes.length, truncated: capture.truncated };
  const child = spawn(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-xerror',
      '-progress',
      'pipe:1',
      '-protocol_whitelist',
      'pipe',
      '-threads',
      '1',
      '-max_pixels',
      '16777216',
      '-err_detect',
      'explode',
      '-f',
      'hevc',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-an',
      '-f',
      'null',
      '-',
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let output = '',
    outputBytes = 0,
    diagnosticBytes = 0,
    limited = false,
    timedOut = false,
    launchFailed = false;
  const abort = () => child.kill();
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 30000);
  signal?.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => {
    outputBytes += chunk.length;
    if (outputBytes > 128 * 1024) {
      limited = true;
      child.kill();
    } else output += chunk.toString('ascii');
  });
  child.stderr.on('data', chunk => {
    diagnosticBytes += chunk.length;
    if (diagnosticBytes > 128 * 1024) {
      limited = true;
      child.kill();
    }
  });
  try {
    const code = await new Promise(resolve => {
      child.once('error', () => {
        launchFailed = true;
      });
      child.once('close', resolve);
      child.stdin.end(capture.bytes);
    });
    signal?.throwIfAborted();
    const frames = [...output.matchAll(/^frame=\s*(\d+)\s*$/gm)].at(-1)?.[1];
    const decodedFrames = Number(frames ?? 0);
    const status = launchFailed
      ? 'decoder-unavailable'
      : timedOut
        ? 'timeout'
        : limited
          ? 'output-limit'
          : code === 0 && decodedFrames > 0 && diagnosticBytes === 0
            ? 'decoded'
            : 'decode-failed';
    return { ...summary, status, decodedFrames };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

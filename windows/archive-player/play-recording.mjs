import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { playArchive } from './archive-playback.mjs';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}

try {
  const { values } = parseArgs({
    options: {
      host: { type: 'string' },
      ffmpeg: { type: 'string' },
      'ffmpeg-sha256': { type: 'string' },
      at: { type: 'string' },
      channel: { type: 'string' },
      camera: { type: 'string' },
      port: { type: 'string', default: '38737' },
      output: { type: 'string' },
      container: { type: 'string', default: 'mkv' },
      input: { type: 'string', default: 'http' },
      'budget-ms': { type: 'string', default: '310000' },
      'long-window': { type: 'boolean' },
      'scan-four': { type: 'boolean' },
      'max-windows': { type: 'string', default: '1' },
      'require-complete': { type: 'boolean' },
      qualify: { type: 'boolean' },
    },
  });
  const { container, output, input, camera } = values;
  const at = Date.parse(values.at);
  const channel = Number(values.channel),
    port = Number(values.port),
    budget = Number(values['budget-ms']);
  const windows = Number(values['max-windows']);
  const longToken = values['long-window'] ? process.env.HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN : undefined;
  const scanToken = values['scan-four'] ? process.env.HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN : undefined;
  const validCamera = camera !== undefined && values.channel === undefined && /^device-[0-9a-f]{24}$/.test(camera);
  if (
    process.platform !== 'win32' ||
    !values.host ||
    !values.ffmpeg ||
    !/^[a-f0-9]{64}$/i.test(values['ffmpeg-sha256'] ?? '') ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(values.at ?? '') ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    at > Date.now() - 15 * 60000 ||
    (!validCamera && (camera !== undefined || !Number.isInteger(channel) || channel < 1 || channel > 256)) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    (values['long-window'] && !/^[a-f0-9]{64}$/.test(longToken ?? '')) ||
    (values['scan-four'] &&
      (values['long-window'] || !/^[a-f0-9]{64}$/.test(scanToken ?? '') || windows !== 1 || !validCamera)) ||
    !Number.isInteger(budget) ||
    budget < 1000 ||
    budget > (longToken ? 690_000 : 315_000) ||
    !['mkv', 'ts'].includes(container) ||
    !['http', 'buffered-pipe'].includes(input) ||
    !Number.isInteger(windows) ||
    windows < 1 ||
    windows > 16 ||
    (windows > 1 && (input !== 'http' || !camera))
  ) {
    throw new Error('Usage: select a camera, an old ISO recording time, the local player and verified FFmpeg.');
  }
  const [host, ffmpeg] = await Promise.all([realpath(values.host), realpath(values.ffmpeg)]);
  const [hostSha256, ffmpegSha256] = await Promise.all([digest(host), digest(ffmpeg)]);
  if (ffmpegSha256 !== values['ffmpeg-sha256'].toLowerCase()) throw new Error('FFmpeg executable SHA-256 mismatch.');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let result;
  try {
    result = await playArchive({
      host,
      ffmpeg,
      port,
      at,
      channel,
      camera,
      container,
      budget,
      input,
      longToken,
      scanToken,
      windows,
      signal: controller.signal,
    });
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
  const report = { format: 3, hostSha256, ffmpegSha256, ...result };
  if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report));
  const expected = scanToken ? 'scan-window-ended' : 'source-and-player-ended';
  const allowed = values['require-complete']
    ? [expected]
    : [expected, 'window-closed', 'budget-exhausted', 'cancelled'];
  if (
    result.failure ||
    result.forcedPlayer ||
    result.nativeExit !== 0 ||
    result.reports.length === 0 ||
    result.reports.some(item => !allowed.includes(item.status) || item.delivery?.forcedRemux)
  )
    process.exitCode = 1;
  else if (
    values.qualify &&
    (result.reports.length !== windows || result.reports.some(item => item.evidence.qualification.result !== 'PASS'))
  )
    process.exitCode = 2;
} catch {
  console.error(
    'The local archive player could not start or complete the request. Check the camera, time, and local executables.',
  );
  process.exitCode = 1;
}

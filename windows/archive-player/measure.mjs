import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const { values } = parseArgs({ options: {
  host: { type: 'string' }, media: { type: 'string' }, output: { type: 'string' },
  'probe-ms': { type: 'string', default: '12000' }, cycles: { type: 'string', default: '1' },
  'stream-bytes-per-second': { type: 'string' }, 'feed-delay-ms': { type: 'string', default: '0' },
  software: { type: 'boolean' }, mute: { type: 'boolean' }, stress: { type: 'boolean' }, directsound: { type: 'boolean' },
} });

function number(value, min, max) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error('Invalid runtime budget');
  }
  return parsed;
}

async function measure(host, media, args, deadlineMs, streamRate, feedDelay) {
  const input = streamRate ? '--stdin-' + path.extname(media).slice(1).toLowerCase() : media;
  const child = spawn(host, [input, ...args], {
    windowsHide: true, stdio: [streamRate ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const feeder = new AbortController();
  let submittedBytes = 0, sourceEof = false, feedFailed = false;
  child.stdin?.on('error', () => {}); // Early stop closes the receiver before the sender reaches EOF.
  const feeding = streamRate ? (async () => {
    try {
      if (feedDelay) await wait(feedDelay, null, { signal: feeder.signal });
      const stream = createReadStream(media, { highWaterMark: 16_384, signal: feeder.signal });
      const started = performance.now();
      for await (const chunk of stream) {
        const delay = started + submittedBytes * 1000 / streamRate - performance.now();
        if (delay > 0) await wait(delay, null, { signal: feeder.signal });
        const more = child.stdin.write(chunk);
        submittedBytes += chunk.length;
        if (!more) await once(child.stdin, 'drain', { signal: feeder.signal });
      }
      sourceEof = true;
    } catch (error) {
      feedFailed = !feeder.signal.aborted && error.code !== 'EPIPE' && error.code !== 'ECONNRESET';
    } finally {
      child.stdin.end();
    }
  })() : null;
  let stdout = '', diagnosticTail = '', timedOut = false, overflow = false, cancelled = false;
  let decoderD3D11vaObserved = false, decoderDxva2Observed = false, demuxFragmentDiscontinuityObserved = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, deadlineMs);
  const cancel = () => {
    cancelled = true;
    child.kill();
  };
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  child.stdout.setEncoding('utf8').on('data', data => {
    if (stdout.length + data.length > 256_000) {
      overflow = true;
      child.kill();
    } else stdout += data;
  });
  child.stderr.setEncoding('utf8').on('data', data => {
    const lines = diagnosticTail + data;
    decoderD3D11vaObserved ||= /Using D3D11VA\b/i.test(lines);
    decoderDxva2Observed ||= /Using DXVA2\b/i.test(lines);
    demuxFragmentDiscontinuityObserved ||= /Fragment sequence discontinuity/i.test(lines);
    // Keep enough overlap to recognize messages split across pipe reads.
    diagnosticTail = lines.slice(-80);
  });
  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => feeder.abort());
      child.once('close', resolve);
    });
    await feeding;
    const reports = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return {
      exitCode, timedOut, overflow, cancelled, reports, submittedBytes, sourceEof, feedFailed,
      decoderD3D11vaObserved, decoderDxva2Observed, demuxFragmentDiscontinuityObserved,
    };
  } finally {
    clearTimeout(timer);
    feeder.abort();
    await feeding;
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

try {
  if (process.platform !== 'win32' || !values.host || !values.media || !values.output) {
    throw new Error('On Windows, supply --host, --media and --output');
  }
  const probeMs = number(values['probe-ms'], 100, 14_400_000);
  const cycles = number(values.cycles, 1, 200);
  const streamRate = values['stream-bytes-per-second'] ? number(values['stream-bytes-per-second'], 1024, 100_000_000) : 0;
  const feedDelay = number(values['feed-delay-ms'], 0, 60_000);
  if (cycles > 1 && cycles * probeMs > 900_000) throw new Error('Repeated probes must be bounded');
  const [host, media] = await Promise.all([realpath(values.host), realpath(values.media)]);
  if (streamRate && (!['.mp4', '.mkv'].includes(path.extname(media).toLowerCase()) || cycles !== 1 || values.stress ||
      (await stat(media)).size > 320 * 1024 * 1024)) throw new Error('The stream probe needs one bounded fMP4 or Matroska file');
  if (!streamRate && feedDelay) throw new Error('Feed delay requires stream mode');
  const [hostSha256, mediaSha256] = await Promise.all([sha256(host), sha256(media)]);
  const args = ['--probe-ms', String(probeMs), '--cycles', String(cycles)];
  for (const flag of ['software', 'mute', 'stress', 'directsound']) if (values[flag]) args.push('--' + flag);
  const result = await measure(host, media, args, cycles * (probeMs + 3000) + 15_000, streamRate, feedDelay);
  const inputUnchanged = mediaSha256 === await sha256(media);
  await mkdir(path.dirname(path.resolve(values.output)), { recursive: true });
  await writeFile(values.output, JSON.stringify({
    hostSha256, mediaSha256, inputUnchanged,
    engine: 'LibVLC 3.0.24', hwnd: true, software: !!values.software, audioDisabled: !!values.mute,
    audioOutput: values.directsound ? 'directsound' : 'mmdevice',
    probeMs, requestedCycles: cycles, stress: !!values.stress, streamRate, feedDelay, ...result,
  }, null, 2) + '\n', { flag: 'wx' });
  if (result.exitCode !== 0 || result.reports.length !== cycles || result.feedFailed || !inputUnchanged ||
      (values.software && (result.decoderD3D11vaObserved || result.decoderDxva2Observed)) ||
      (!values.stress && feedDelay < probeMs && result.reports.some(report => !report.picturesDisplayed))) {
    process.exitCode = 1;
  }
} catch {
  // An I/O or launch error can include a path to private media.
  console.error('Archive player measurement failed. Check arguments, local files, and output availability.');
  process.exitCode = 1;
}

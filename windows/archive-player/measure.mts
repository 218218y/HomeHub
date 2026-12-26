import { spawn } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { Writable } from 'node:stream';
import { fileSha256 } from './file-sha256.mts';
import { loopbackMedia } from './loopback-media.mts';

const { values } = parseArgs({
  options: {
    host: { type: 'string' },
    media: { type: 'string' },
    output: { type: 'string' },
    'probe-ms': { type: 'string', default: '12000' },
    cycles: { type: 'string', default: '1' },
    'stream-bytes-per-second': { type: 'string' },
    'feed-delay-ms': { type: 'string', default: '0' },
    transport: { type: 'string' },
    demux: { type: 'string' },
    'min-media-ms': { type: 'string', default: '0' },
    'min-pictures': { type: 'string', default: '0' },
    software: { type: 'boolean' },
    mute: { type: 'boolean' },
    stress: { type: 'boolean' },
    directsound: { type: 'boolean' },
  },
});

/** The fields of the native report that the result depends on. The rest is written as it came. */
interface NativeReport {
  picturesDisplayed: number;
  engineClockAtLastPicturePollMs: number;
  endedBy: string;
  input?: { contiguousOffset: number; close: number; errors: number; eof: number };
}
interface Source {
  transport: string;
  streamRate: number;
  feedDelay: number;
  mediaBytes: number;
}

function number(value: string, min: number, max: number) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error('Invalid runtime budget');
  }
  return parsed;
}

async function measure(
  host: string,
  media: string,
  args: string[],
  deadlineMs: number,
  { transport, streamRate, feedDelay, mediaBytes }: Source,
) {
  const extension = path.extname(media).slice(1).toLowerCase();
  const isPipe = transport === 'pipe' || transport === 'buffered-pipe';
  const isHttp = transport === 'http' || transport === 'http-fixed';
  const feeder = new AbortController();
  const delivery = {
    submittedBytes: 0,
    flushedBytes: 0,
    sourceEof: false,
    writableFinished: false,
    feedError: null as string | null,
    backpressureWrites: 0,
    deliveryMs: null as number | null,
  };
  let feeding: Promise<void> | undefined;
  async function feed(sink: Writable, signal: AbortSignal) {
    const started = performance.now();
    sink.on('error', () => {});
    try {
      const finishedSink = finished(sink, { readable: false, signal, cleanup: true });
      // A close can arrive while the file reader or paced writer awaits.
      void finishedSink.catch(() => {});
      if (feedDelay) await wait(feedDelay, null, { signal });
      const stream = createReadStream(media, { highWaterMark: 16_384, signal });
      const pacingStart = performance.now();
      for await (const chunk of stream) {
        const delay = pacingStart + (delivery.submittedBytes * 1000) / streamRate - performance.now();
        if (delay > 0) await wait(delay, null, { signal });
        if (sink.destroyed) throw Object.assign(new Error('Sink closed'), { code: 'sink-closed' });
        delivery.submittedBytes += chunk.length;
        await new Promise<void>((resolve, reject) => {
          const accepted = sink.write(chunk, error => (error ? reject(error) : resolve()));
          if (!accepted) delivery.backpressureWrites++;
        });
        delivery.flushedBytes += chunk.length;
      }
      delivery.sourceEof = true;
      sink.end();
      await finishedSink;
      delivery.writableFinished = true;
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException).code);
      delivery.feedError = ['EPIPE', 'ECONNRESET', 'sink-closed', 'ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE'].includes(
        code,
      )
        ? code
        : 'delivery-failed';
    } finally {
      if (!sink.writableEnded) sink.end();
      delivery.deliveryMs = Math.round(performance.now() - started);
    }
  }
  const endpoint = isHttp
    ? await loopbackMedia({
        type: extension === 'mkv' ? 'video/x-matroska' : extension === 'ts' ? 'video/mp2t' : 'video/mp4',
        length: transport === 'http-fixed' ? mediaBytes : undefined,
        signal: feeder.signal,
        write(sink, signal) {
          return (feeding = feed(sink, signal));
        },
      })
    : null;
  const input = isPipe ? '--stdin-' + extension : isHttp ? '--loopback' : media;
  const child = spawn(host, [input, ...args], {
    windowsHide: true,
    stdio: [isPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    env: endpoint ? { ...process.env, HOMEHUB_ARCHIVE_PROBE_URL: endpoint.url } : process.env,
  });
  if (isPipe && child.stdin) feeding = feed(child.stdin, feeder.signal);
  let stdout = '',
    diagnosticTail = '',
    timedOut = false,
    overflow = false,
    cancelled = false;
  let decoderD3D11vaObserved = false,
    decoderDxva2Observed = false,
    demuxFragmentDiscontinuityObserved = false;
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
  child.stdout?.setEncoding('utf8').on('data', (data: string) => {
    if (stdout.length + data.length > 256_000) {
      overflow = true;
      child.kill();
    } else stdout += data;
  });
  child.stderr?.setEncoding('utf8').on('data', (data: string) => {
    const lines = diagnosticTail + data;
    decoderD3D11vaObserved ||= /Using D3D11VA\b/i.test(lines);
    decoderDxva2Observed ||= /Using DXVA2\b/i.test(lines);
    demuxFragmentDiscontinuityObserved ||= /Fragment sequence discontinuity/i.test(lines);
    // Keep enough overlap to recognize messages split across pipe reads.
    diagnosticTail = lines.slice(-80);
  });
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => {
        feeder.abort();
        endpoint?.close();
      });
      child.once('close', resolve);
    });
    await feeding;
    const reports = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as NativeReport);
    return {
      exitCode,
      timedOut,
      overflow,
      cancelled,
      reports,
      ...delivery,
      httpClaimed: endpoint?.claimed() ?? null,
      decoderD3D11vaObserved,
      decoderDxva2Observed,
      demuxFragmentDiscontinuityObserved,
    };
  } finally {
    clearTimeout(timer);
    feeder.abort();
    endpoint?.close();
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
  const transport = values.transport ?? (values['stream-bytes-per-second'] ? 'pipe' : 'file');
  if (!['file', 'callback-file', 'pipe', 'buffered-pipe', 'http', 'http-fixed'].includes(transport))
    throw new Error('Invalid transport');
  if (values.demux && !['avformat', 'mkv'].includes(values.demux)) throw new Error('Invalid demuxer');
  const streaming = !['file', 'callback-file'].includes(transport);
  const streamRate = number(values['stream-bytes-per-second'] ?? '100000000', 1024, 100_000_000);
  const feedDelay = number(values['feed-delay-ms'], 0, 60_000);
  const minMediaMs = number(values['min-media-ms'], 0, probeMs);
  const minPictures = number(values['min-pictures'], 0, 1_000_000);
  if (cycles > 1 && cycles * probeMs > 900_000) throw new Error('Repeated probes must be bounded');
  const [host, media] = await Promise.all([realpath(values.host), realpath(values.media)]);
  const mediaBytes = (await stat(media)).size;
  if (
    streaming &&
    (!['.mp4', '.mkv', '.ts'].includes(path.extname(media).toLowerCase()) ||
      cycles !== 1 ||
      values.stress ||
      mediaBytes <= 0 ||
      mediaBytes > 320 * 1024 * 1024)
  )
    throw new Error('The stream probe needs one bounded media file');
  if (transport === 'buffered-pipe' && mediaBytes > 64 * 1024 * 1024)
    throw new Error('The buffer is limited to 64 MiB');
  if (!streaming && feedDelay) throw new Error('Feed delay requires stream mode');
  const [hostSha256, mediaSha256] = await Promise.all([fileSha256(host), fileSha256(media)]);
  const args = ['--probe-ms', String(probeMs), '--cycles', String(cycles)];
  for (const flag of ['software', 'mute', 'stress', 'directsound'] as const) if (values[flag]) args.push('--' + flag);
  if (values.demux) args.push(values.demux === 'mkv' ? '--mkv-demux' : '--avformat');
  if (transport === 'callback-file') args.push('--callback-file');
  if (transport === 'buffered-pipe') args.push('--buffered-pipe');
  const result = await measure(host, media, args, cycles * (probeMs + 3000) + 15_000, {
    transport,
    streamRate,
    feedDelay,
    mediaBytes,
  });
  const inputUnchanged = mediaSha256 === (await fileSha256(media));
  const expectPlayback = !values.stress && feedDelay < probeMs;
  const termination = result.reports.at(-1)?.endedBy;
  const deliveryOk =
    !streaming ||
    (result.sourceEof && result.writableFinished && result.flushedBytes === mediaBytes && !result.feedError);
  const bytesConsumed = isPipeEvidence(transport, result, mediaBytes);
  await mkdir(path.dirname(path.resolve(values.output)), { recursive: true });
  await writeFile(
    values.output,
    JSON.stringify(
      {
        hostSha256,
        mediaSha256,
        mediaBytes,
        inputUnchanged,
        transport,
        demux: values.demux ?? null,
        deliveryOk,
        bytesConsumed,
        engine: 'LibVLC 3.0.24',
        hwnd: true,
        software: !!values.software,
        audioDisabled: !!values.mute,
        audioOutput: values.directsound ? 'directsound' : 'mmdevice',
        probeMs,
        requestedCycles: cycles,
        stress: !!values.stress,
        streamRate: streaming ? streamRate : null,
        feedDelay,
        minMediaMs,
        minPictures,
        ...result,
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  if (
    result.exitCode !== 0 ||
    result.reports.length !== cycles ||
    !inputUnchanged ||
    (values.software && (result.decoderD3D11vaObserved || result.decoderDxva2Observed)) ||
    (expectPlayback &&
      (result.reports.some(
        report =>
          report.picturesDisplayed < Math.max(1, minPictures) || report.engineClockAtLastPicturePollMs < minMediaMs,
      ) ||
        (streaming && termination === 'player-ended' && (!deliveryOk || bytesConsumed === false))))
  ) {
    process.exitCode = 1;
  }
} catch {
  // An I/O or launch error can include a path to private media.
  console.error('Archive player measurement failed. Check arguments, local files, and output availability.');
  process.exitCode = 1;
}

function isPipeEvidence(transport: string, result: { reports: NativeReport[] }, bytes: number) {
  if (transport !== 'pipe' && transport !== 'buffered-pipe') return null;
  const input = result.reports[0]?.input;
  return !!input && input.contiguousOffset === bytes && input.close === 1 && input.errors === 0 && input.eof > 0;
}

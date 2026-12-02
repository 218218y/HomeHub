import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { loopbackMedia } from './loopback-media.mjs';
import { openRecording } from './recording-source.mjs';

function exited(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}

async function run({ host, ffmpeg, hostSha256, ffmpegSha256, port, at, channel, output, container, budget, input, longToken }) {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(budget + 10_000)]);
  let relay, player, nativeClosed, transfer, archive, remux;
  let playerStdout = '', transportBytes = 0, outputFinished = false, failure, nativeExit, remuxExit;
  let forcedPlayer = false, forcedRemux = false;
  const cancelled = () => abort.abort();
  const childEnv = { ...process.env };
  delete childEnv.CAMERA_ARCHIVE_LONG_NATIVE_TOKEN;
  delete childEnv.HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN;
  process.once('SIGINT', cancelled);
  process.once('SIGTERM', cancelled);
  function stopWorker(process) {
    return process?.exitCode === null && process.signalCode === null ? process.kill() : false;
  }
  try {
    relay = input === 'http' ? await loopbackMedia({
      type: container === 'mkv' ? 'video/x-matroska' : 'video/mp2t', signal,
      write(sink, disconnect) { return transfer = streamArchive(sink, disconnect); },
    }) : null;
    const args = [input === 'http' ? '--loopback' : '--stdin-' + container, '--probe-ms', String(budget), '--directsound'];
    if (container === 'mkv') args.push('--avformat');
    if (relay) args.push('--watch-parent');
    if (input === 'buffered-pipe') args.push('--buffered-pipe');
    player = spawn(host, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: relay ? { ...childEnv, HOMEHUB_ARCHIVE_PROBE_URL: relay.url } : childEnv });
    player.stdin.on('error', () => {});
    nativeClosed = exited(player);
    player.stdout.setEncoding('utf8').on('data', part => {
      if (playerStdout.length + part.length <= 16000) playerStdout += part;
      else abort.abort();
    });
    if (!relay) transfer = streamArchive(player.stdin, signal);
    const onTimeout = () => {
      relay?.close();
      // The pipe close releases Read. The player has its own deadline.
      player.stdin?.destroy();
    };
    signal.addEventListener('abort', onTimeout, { once: true });
    const force = setTimeout(() => { forcedPlayer = stopWorker(player); }, budget + 16_000);
    try { nativeExit = await nativeClosed; }
    finally {
      clearTimeout(force);
      signal.removeEventListener('abort', onTimeout);
    }
  } finally {
    abort.abort();
    relay?.close();
    await transfer;
    await archive?.close();
    process.removeListener('SIGINT', cancelled);
    process.removeListener('SIGTERM', cancelled);
  }
  const renderer = playerStdout.trim() ? JSON.parse(playerStdout) : null;
  const nativeStop = archive?.outcome.receipt?.nativeStop;
  const report = {
    container, input, hostSha256, ffmpegSha256, nativeExit, remuxExit, outputFinished, transportBytes, forcedPlayer, forcedRemux,
    cameraTerminal: archive?.outcome.terminal ?? null, cameraInputBytes: archive?.outcome.inputBytes ?? 0,
    cameraLeaseEnded: archive?.outcome.leaseEnded ?? null,
    cameraProducerError: archive?.outcome.producerError ?? null,
    sourceBoundary: nativeStop && ['parameter-change', 'codec-change', 'unattributed', 'clock-backstep',
      'co-timed-budget', 'video-silence', 'window-deadline', 'bridge-disconnected'].includes(nativeStop.category) &&
      Number.isSafeInteger(nativeStop.previousMs) && Number.isSafeInteger(nativeStop.observedMs)
      ? nativeStop : null,
    lastSourceSubmissionMs: Number.isSafeInteger(archive?.outcome.receipt?.lastMs) ? archive.outcome.receipt.lastMs : null,
    nextWindowOffered: archive?.outcome.next != null,
    timing: archive?.timing ?? null, renderer, failure,
  };
  if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report));
  if (failure || forcedPlayer || forcedRemux || nativeExit !== 0 || !renderer?.picturesDisplayed ||
      (renderer.endedBy === 'player-ended' && !outputFinished)) process.exitCode = 1;

  async function streamArchive(sink, downstream) {
    let closing;
    sink.on('error', () => {});
    try {
      archive = await openRecording({ port, at, channel, signal: downstream, longToken });
      const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-copyts', '-protocol_whitelist', 'pipe', '-f', 'mp4',
        '-i', 'pipe:0', '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy'];
      if (container === 'ts') args.push('-c:a', 'aac', '-f', 'mpegts');
      else args.push('-c:a', 'copy', '-f', 'matroska', '-live', '1', '-cluster_time_limit', '500');
      args.push('-avoid_negative_ts', 'disabled', '-flush_packets', '1', 'pipe:1');
      remux = spawn(ffmpeg, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: childEnv });
      closing = exited(remux);
      void closing.catch(() => {});
      const receipt = async function* (readable) {
        for await (const chunk of readable) {
          transportBytes += chunk.length;
          yield chunk;
        }
      };
      await Promise.all([
        pipeline(Readable.from(archive.media), remux.stdin, { signal: archive.signal }),
        pipeline(remux.stdout, receipt, sink, { signal: downstream, end: false }),
      ]);
      remuxExit = await closing;
      if (remuxExit !== 0 || archive.outcome.terminal !== 'complete') throw new Error('incomplete-remux');
      const drain = finished(sink, { readable: false, signal: downstream, cleanup: true });
      sink.end();
      await drain;
      outputFinished = true;
    } catch {
      if (!downstream.aborted) failure = 'camera-or-remux-ended-without-complete-media';
      sink.destroy();
    } finally {
      await archive?.close();
      if (closing) {
        // Aborting the pipelines closes FFmpeg's standard streams. Reserve
        // forced termination for a subprocess that does not exit on closure.
        const deadline = setTimeout(() => { forcedRemux = stopWorker(remux); }, 1900);
        try { remuxExit = await closing.catch(() => null); }
        finally { clearTimeout(deadline); }
      }
    }
  }
}

try {
  const { values } = parseArgs({ options: {
    host: { type: 'string' }, ffmpeg: { type: 'string' }, 'ffmpeg-sha256': { type: 'string' },
    at: { type: 'string' }, channel: { type: 'string' }, port: { type: 'string', default: '38737' },
    output: { type: 'string' }, container: { type: 'string', default: 'mkv' },
    input: { type: 'string', default: 'http' }, 'budget-ms': { type: 'string', default: '310000' },
    'long-window': { type: 'boolean' },
  } });
  const { container, output, input } = values;
  const at = Date.parse(values.at);
  const channel = Number(values.channel), port = Number(values.port), budget = Number(values['budget-ms']);
  const longToken = values['long-window'] ? process.env.HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN : undefined;
  if (process.platform !== 'win32' || !values.host || !values.ffmpeg ||
      !/^[a-f0-9]{64}$/i.test(values['ffmpeg-sha256'] ?? '') ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(values.at ?? '') ||
      !Number.isSafeInteger(at) || at < 0 || at > (Date.now() - 15 * 60000) ||
      !Number.isInteger(channel) || channel < 1 || channel > 256 ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      (values['long-window'] && !/^[a-f0-9]{64}$/.test(longToken ?? '')) ||
      !Number.isInteger(budget) || budget < 1000 || budget > (longToken ? 690_000 : 315_000) ||
      !['mkv', 'ts'].includes(container) || !['http', 'buffered-pipe'].includes(input)) {
    throw new Error('Usage: select a camera channel, an old ISO recording time, the local player and verified FFmpeg.');
  }
  const [host, ffmpeg] = await Promise.all([realpath(values.host), realpath(values.ffmpeg)]);
  const [hostSha256, ffmpegSha256] = await Promise.all([digest(host), digest(ffmpeg)]);
  if (ffmpegSha256 !== values['ffmpeg-sha256'].toLowerCase()) throw new Error('FFmpeg executable SHA-256 mismatch.');
  await run({ host, ffmpeg, hostSha256, ffmpegSha256, port, at, channel, output, container, budget, input, longToken });
} catch {
  console.error('The local archive player could not start or complete the request. Check the camera, time, and local executables.');
  process.exitCode = 1;
}

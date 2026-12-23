import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { loopbackMedia } from './loopback-media.mjs';
import {
  archiveEpochs,
  nextRecording,
  openRecordingSession,
  sourceAssessment,
  sourceRecoverySecond,
} from './recording-source.mjs';

function workerExit(child) {
  return new Promise(resolve => {
    child.once('error', () => resolve('spawn-failed'));
    child.once('close', code => resolve(code));
  });
}

async function stopWorker(child, closed, waitMs) {
  let forced = false;
  const deadline = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) forced = child.kill();
  }, waitMs);
  try {
    return { exit: await closed, forced };
  } finally {
    clearTimeout(deadline);
  }
}

const remuxMessages = new Map([
  ['non-monotonic-timestamp', /non.monoton|invalid dts|invalid pts/i],
  ['invalid-media', /invalid data|moov atom not found|error parsing|corrupt|partial file/i],
  ['downstream-write', /broken pipe|error writing|error submitting a packet/i],
  ['unsupported-format', /not supported|unsupported|could not find tag|codec parameters/i],
]);

function remuxDiagnostics(stream) {
  const counts = {};
  let line = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    const lines = chunk.split('\n');
    line = (line + lines.shift()).slice(0, 512);
    for (const next of lines) {
      const code = [...remuxMessages].find(([, pattern]) => pattern.test(line))?.[0] ?? 'other';
      if (line.trim()) counts[code] = Math.min(1000000, (counts[code] ?? 0) + 1);
      line = next.slice(0, 512);
    }
  });
  return counts;
}

async function* nativeProbes(stdout) {
  let line = '';
  stdout.setEncoding('utf8');
  for await (const chunk of stdout) {
    const lines = (line + chunk).split('\n');
    line = lines.pop();
    if (line.length > 16000) throw new Error('Oversized native player report');
    for (const text of lines) {
      if (text.length > 16000) throw new Error('Oversized native player report');
      const probe = JSON.parse(text);
      if (
        !Number.isSafeInteger(probe?.cycle) ||
        !Number.isSafeInteger(probe.picturesDisplayed) ||
        probe.picturesDisplayed < 0 ||
        typeof probe.endedBy !== 'string'
      )
        throw new Error('Invalid native player report');
      yield probe;
    }
  }
  if (line.trim()) throw new Error('Truncated native player report');
}

function remuxArguments(container) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-copyts',
    '-protocol_whitelist',
    'pipe',
    '-f',
    'mp4',
    '-i',
    'pipe:0',
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:v',
    'copy',
  ];
  if (container === 'ts') args.push('-c:a', 'aac', '-f', 'mpegts');
  else args.push('-c:a', 'copy', '-f', 'matroska', '-live', '1', '-cluster_time_limit', '500');
  args.push('-avoid_negative_ts', 'disabled', '-flush_packets', '1', 'pipe:1');
  return args;
}

export function classifyGeneration(delivery, renderer, remuxExit, signalAborted) {
  if (delivery?.source === 'producer-error') return 'producer-error';
  if (signalAborted) return 'cancelled';
  if (renderer?.endedBy === 'budget') return 'budget-exhausted';
  if (renderer?.endedBy === 'interrupted') return 'window-closed';
  if (renderer?.endedBy !== 'player-ended' || !renderer.picturesDisplayed) return 'player-failure';
  if (!delivery || !['source-complete', 'source-scan-ended'].includes(delivery.source))
    return delivery?.source ?? 'no-media';
  if (remuxExit !== 0 || !delivery.outputFinished) return 'remux-failure';
  return delivery.source === 'source-scan-ended' ? 'scan-window-ended' : 'source-and-player-ended';
}

export function assessGeneration(delivery, renderer, status) {
  const rendererEnded = renderer?.endedBy === 'player-ended';
  const displayCount = Number.isSafeInteger(renderer?.picturesDisplayed) ? renderer.picturesDisplayed : null;
  const lostCount = Number.isSafeInteger(renderer?.picturesLost) ? renderer.picturesLost : null;
  const audio = delivery?.assessment?.audio?.status ?? 'unknown';
  const reasons = [];
  const technical = status === 'source-and-player-ended';
  if (!technical) reasons.push(status);
  if (audio === 'missing' || audio === 'degraded') reasons.push('source-audio-' + audio);
  if (rendererEnded && displayCount > 0 && lostCount >= displayCount)
    reasons.push('renderer-reported-substantial-picture-loss');
  if (audio === 'mux-timing-verified' && renderer?.audioBuffersPlayed === 0)
    reasons.push('renderer-reported-no-audio-played');
  return {
    version: 1,
    mux: delivery?.outputFinished && delivery.remuxExit === 0 ? 'drained' : 'unverified',
    renderer: {
      state: rendererEnded ? 'ended' : (renderer?.endedBy ?? 'unknown'),
      tail: 'unknown',
      displayCount,
      lostCount,
    },
    qualification: reasons.length
      ? { result: 'FAIL', reasons }
      : {
          result: 'BLOCKED',
          reasons: [audio === 'unknown' ? 'source-audio-unverified' : 'renderer-frame-identity-and-av-sync-unverified'],
        },
  };
}

export async function playArchive(options) {
  const {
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
    windows = 1,
    signal,
    includeRecovery = false,
    browserHandoff = false,
  } = options;
  const abort = new AbortController();
  const active = AbortSignal.any([signal, abort.signal]);
  const childEnv = { ...process.env };
  delete childEnv.CAMERA_ARCHIVE_LONG_NATIVE_TOKEN;
  delete childEnv.HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN;
  delete childEnv.HOMEHUB_ARCHIVE_PROBE_URL;
  const started = performance.now();
  const progress = () => Math.round(performance.now() - started);
  const reports = [];
  let playback,
    player,
    playerExit,
    probe,
    generation,
    nativeExit,
    forcedPlayer = false,
    failure;

  async function streamArchive(sink, downstream, current) {
    let archive, remux, closing;
    const delivery = {
      source: 'open-failure',
      outputFinished: false,
      remuxInputBytes: 0,
      remuxOutputBytes: 0,
      consumerBytes: null,
      remuxExit: null,
      forcedRemux: false,
      timings: { relayOpenedMs: progress() },
    };
    current.delivery = delivery;
    sink.on('error', () => {});
    try {
      playback ??= await openRecordingSession({
        port,
        at,
        channel,
        camera,
        signal: active,
        longToken,
        scanToken,
        browserHandoff,
      });
      archive = await playback.open(current.at, { continuing: current.number > 1, signal: downstream });
      delivery.timing = archive.timing;
      delivery.timings.cameraHeadersMs = progress();
      remux = spawn(ffmpeg, remuxArguments(container), {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      });
      closing = workerExit(remux);
      delivery.remuxDiagnostics = remuxDiagnostics(remux.stderr);
      async function* source() {
        for await (const chunk of archive.media) {
          delivery.timings.firstRemuxInputMs ??= progress();
          delivery.timings.lastRemuxInputMs = progress();
          delivery.remuxInputBytes += chunk.length;
          yield chunk;
        }
        delivery.timings.sourceEofMs = progress();
        delivery.assessment = sourceAssessment(archive.outcome, archive.window);
        delivery.source = delivery.assessment.status;
      }
      async function* received(readable) {
        for await (const chunk of readable) {
          delivery.timings.firstRemuxOutputMs ??= progress();
          delivery.timings.lastRemuxOutputMs = progress();
          delivery.remuxOutputBytes += chunk.length;
          yield chunk;
        }
      }
      const processing = AbortSignal.any([active, downstream, archive.signal]);
      const transfers = [
        pipeline(Readable.from(source()), remux.stdin, { signal: processing }),
        pipeline(remux.stdout, received, sink, { signal: processing, end: false }),
      ];
      try {
        await Promise.all(transfers);
      } catch (error) {
        // Abort the actual HTTP reader before waiting for the other pipeline.
        // Destroying a Readable.from(asyncIterator) alone cannot interrupt a
        // pending network read; the camera lease could otherwise stay busy.
        archive.close();
        await Promise.allSettled(transfers);
        throw error;
      }
      delivery.remuxExit = await closing;
      if (delivery.remuxExit !== 0 || archive.outcome.terminal !== 'complete') throw new Error('Incomplete remux');
      const flushed = finished(sink, { readable: false, signal: processing, cleanup: true });
      sink.end();
      await flushed;
      delivery.outputFinished = true;
      delivery.timings.relayFinishedMs = progress();
      current.next = nextRecording(archive.outcome, archive.window, delivery.assessment);
      current.successorOffered = archive.window.next === archive.window.end;
    } catch {
      if (archive && delivery.source === 'open-failure') {
        delivery.source =
          archive.outcome.terminal === 'producer-error'
            ? 'producer-error'
            : archive.outcome.streamError
              ? 'truncated'
              : active.aborted || downstream.aborted
                ? 'cancelled'
                : playback?.leaseEnded === 'peer-closed'
                  ? 'lease-lost'
                  : 'transfer-failure';
      }
      sink.destroy();
    } finally {
      archive?.close();
      if (archive) {
        const { outcome } = archive;
        delivery.assessment ??= sourceAssessment(outcome, archive.window);
        delivery.sourceBytes = outcome.inputBytes;
        delivery.terminal = outcome.terminal;
        delivery.producerError = outcome.producerError ?? null;
        delivery.streamError = outcome.streamError ?? null;
        delivery.sourceFirstMs = outcome.receipt?.firstMs ?? null;
        delivery.sourceLastMs = outcome.receipt?.lastMs ?? null;
        if (includeRecovery) current.recoveryAt = sourceRecoverySecond(archive);
        delivery.epochs = archiveEpochs(outcome.receipt);
        const audio = outcome.receipt?.audioAccounting;
        if (audio) {
          const fields = [
            'rate',
            'inputSamples',
            'writtenSamples',
            'beforeOriginSamples',
            'invalidClockSamples',
            'overlapDroppedSamples',
            'overlapTicks',
            'quantizedShiftTicks',
            'gapTicks',
            'encodeFailureSamples',
          ];
          if (fields.every(key => Number.isSafeInteger(audio[key]) && audio[key] >= 0)) {
            delivery.audioAccounting = Object.fromEntries(fields.map(key => [key, audio[key]]));
          }
        }
        const boundary = outcome.receipt?.nativeStop;
        delivery.sourceBoundary =
          boundary &&
          [
            'parameter-change',
            'codec-change',
            'unattributed',
            'clock-backstep',
            'late-next-clip',
            'next-clip-unproven',
            'window-end',
            'unconfirmed-epoch',
            'co-timed-budget',
            'video-silence',
            'window-deadline',
            'bridge-disconnected',
          ].includes(boundary.category) &&
          Number.isSafeInteger(boundary.previousMs) &&
          Number.isSafeInteger(boundary.observedMs)
            ? { category: boundary.category, previousMs: boundary.previousMs, observedMs: boundary.observedMs }
            : null;
        const drops = outcome.receipt?.audioStageDrops;
        if (
          drops &&
          ['overflowPackets', 'overflowSamples', 'unconfirmedPackets', 'unconfirmedSamples'].every(
            key => Number.isSafeInteger(drops[key]) && drops[key] >= 0,
          )
        ) {
          delivery.sourceAudioStageDrops = {
            overflowPackets: drops.overflowPackets,
            overflowSamples: drops.overflowSamples,
            unconfirmedPackets: drops.unconfirmedPackets,
            unconfirmedSamples: drops.unconfirmedSamples,
          };
        }
      }
      if (closing) {
        const closed = await stopWorker(remux, closing, 1900);
        delivery.remuxExit = closed.exit;
        delivery.forcedRemux = closed.forced;
      }
    }
  }

  try {
    for (let number = 1, nextAt = at; number <= windows; number++) {
      const current = { number, at: nextAt, openedMs: progress(), next: null };
      generation = current;
      const generationAbort = new AbortController();
      const generationSignal = AbortSignal.any([active, generationAbort.signal]);
      const deadline = setTimeout(() => {
        failure = 'generation-timeout';
        abort.abort();
      }, budget + 10000);
      const stopped = Promise.withResolvers();
      const stop = () => {
        stopped.resolve({ done: true });
        current.relay?.close();
        player?.stdin.destroy();
      };
      active.addEventListener('abort', stop, { once: true });
      let renderer;
      try {
        active.throwIfAborted();
        if (input === 'http') {
          current.relay = await loopbackMedia({
            type: container === 'mkv' ? 'video/x-matroska' : 'video/mp2t',
            signal: active,
            write(sink, disconnect) {
              return (current.transfer = streamArchive(sink, disconnect, current));
            },
          });
        }
        if (!player) {
          const args = [
            input === 'http' ? '--loopback' : '--stdin-' + container,
            '--probe-ms',
            String(budget),
            '--directsound',
          ];
          if (container === 'mkv') args.push('--avformat');
          if (current.relay) args.push('--watch-parent');
          if (windows > 1) args.push('--follow-loopback');
          if (input === 'buffered-pipe') args.push('--buffered-pipe');
          player = spawn(host, args, {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'ignore'],
            env: current.relay ? { ...childEnv, HOMEHUB_ARCHIVE_PROBE_URL: current.relay.url } : childEnv,
          });
          player.stdin.on('error', () => {});
          playerExit = workerExit(player);
          probe = nativeProbes(player.stdout);
          if (!current.relay) current.transfer = streamArchive(player.stdin, generationSignal, current);
        } else {
          await new Promise((resolve, reject) =>
            player.stdin.write(current.relay.url + '\n', error => (error ? reject(error) : resolve())),
          );
        }
        const item = await Promise.race([probe.next(), stopped.promise]);
        renderer = item.value;
        if (renderer && renderer.cycle !== number) throw new Error('Unexpected native playback generation');
      } finally {
        try {
          if (renderer?.endedBy !== 'player-ended') {
            generationAbort.abort();
            current.relay?.close();
          }
          await current.transfer;
        } finally {
          current.relay?.close();
          clearTimeout(deadline);
          active.removeEventListener('abort', stop);
        }
      }
      const delivery = current.delivery;
      const status = classifyGeneration(delivery, renderer, delivery?.remuxExit, active.aborted);
      const evidence = assessGeneration(delivery, renderer, status);
      const nextWindow = !current.successorOffered
        ? 'not-offered'
        : current.next === null
          ? 'source-av-unverified'
          : 'rendered-tail-unverified';
      reports.push({
        generation: number,
        openedMs: current.openedMs,
        closedMs: progress(),
        status,
        evidence,
        renderer: renderer ?? null,
        delivery: delivery ?? null,
        nextWindowOffered: Boolean(current.successorOffered),
        nextWindow,
      });
      if (status !== 'source-and-player-ended' || current.next === null || evidence.renderer.tail !== 'verified') break;
      nextAt = current.next;
    }
  } catch {
    failure ??= active.aborted ? 'cancelled' : 'player-or-control-failure';
  } finally {
    abort.abort();
    generation?.relay?.close();
    if (player) {
      player.stdin.destroy();
      const done = await stopWorker(player, playerExit, 3000);
      nativeExit = done.exit;
      forcedPlayer = done.forced;
    }
    await playback?.close();
  }
  return {
    container,
    input,
    reports,
    nativeExit: nativeExit ?? null,
    forcedPlayer,
    cameraLeaseEnded: playback?.leaseEnded ?? null,
    failure: failure ?? null,
    ...(includeRecovery && Number.isSafeInteger(generation?.recoveryAt) && { recoveryAt: generation.recoveryAt }),
  };
}

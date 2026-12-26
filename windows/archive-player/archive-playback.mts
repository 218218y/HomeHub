import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import type { Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { loopbackMedia } from './loopback-media.mts';
import {
  archiveEpochs,
  nextRecording,
  openRecordingSession,
  sourceAssessment,
  sourceRecoverySecond,
} from './recording-source.mts';
import type { Outcome } from './recording-source.mts';

type Exit = number | string | null;
type RecordingSession = Awaited<ReturnType<typeof openRecordingSession>>;
type Archive = Awaited<ReturnType<RecordingSession['open']>>;

/** One line of the native player: what it displayed in one generation, and why it ended. */
interface Probe {
  cycle: number;
  picturesDisplayed: number;
  endedBy: string;
  picturesLost?: number;
  audioBuffersPlayed?: number;
  finalStatsAvailable?: boolean;
}
interface Boundary {
  category: string;
  previousMs: number;
  observedMs: number;
}
/** What the camera sent and what the remuxer passed on in one generation. */
interface Delivery {
  source: string;
  outputFinished: boolean;
  remuxInputBytes: number;
  remuxOutputBytes: number;
  consumerBytes: null;
  remuxExit: Exit;
  forcedRemux: boolean;
  timings: Record<string, number>;
  timing?: Archive['timing'];
  remuxDiagnostics?: Record<string, number>;
  assessment?: ReturnType<typeof sourceAssessment>;
  sourceBytes?: number;
  terminal?: Outcome['terminal'];
  producerError?: string | null;
  streamError?: string | null;
  sourceFirstMs?: number | null;
  sourceLastMs?: number | null;
  epochs?: ReturnType<typeof archiveEpochs>;
  audioAccounting?: Record<string, number>;
  sourceBoundary?: Boundary | null;
  sourceAudioStageDrops?: Record<string, number>;
}
/** One media window that one native window plays. */
interface Generation {
  number: number;
  at: number;
  openedMs: number;
  next: number | null;
  delivery?: Delivery;
  relay?: Awaited<ReturnType<typeof loopbackMedia>>;
  transfer?: Promise<void>;
  successorOffered?: boolean;
  recoveryAt?: number | undefined;
}

export interface PlaybackOptions {
  host: string;
  ffmpeg: string;
  port: number;
  /** The time of the recording in milliseconds. */
  at: number;
  channel?: number;
  camera?: string | undefined;
  container: string;
  budget: number;
  input: string;
  longToken?: string | undefined;
  scanToken?: string | undefined;
  windows?: number;
  signal: AbortSignal;
  includeRecovery?: boolean;
  browserHandoff?: boolean;
}

function workerExit(child: ChildProcess) {
  return new Promise<Exit>(resolve => {
    child.once('error', () => resolve('spawn-failed'));
    child.once('close', code => resolve(code));
  });
}

async function stopWorker(child: ChildProcess, closed: Promise<Exit>, waitMs: number) {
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

function remuxDiagnostics(stream: Readable) {
  const counts: Record<string, number> = {};
  let line = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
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

async function* nativeProbes(stdout: Readable): AsyncGenerator<Probe, undefined> {
  let line = '';
  stdout.setEncoding('utf8');
  for await (const chunk of stdout) {
    const lines = (line + chunk).split('\n');
    line = lines.pop() ?? '';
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
  return undefined;
}

function remuxArguments(container: string) {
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

const count = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);

export function classifyGeneration(
  delivery: Delivery | undefined,
  renderer: Probe | undefined,
  remuxExit: Exit | undefined,
  signalAborted: boolean,
) {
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

export function assessGeneration(delivery: Delivery | undefined, renderer: Probe | undefined, status: string) {
  const rendererEnded = renderer?.endedBy === 'player-ended';
  const displayCount = count(renderer?.picturesDisplayed);
  const lostCount = count(renderer?.picturesLost);
  const audio = delivery?.assessment?.audio?.status ?? 'unknown';
  const reasons: string[] = [];
  const technical = status === 'source-and-player-ended';
  if (!technical) reasons.push(status);
  if (audio === 'missing' || audio === 'degraded') reasons.push('source-audio-' + audio);
  if (rendererEnded && displayCount && lostCount !== null && lostCount >= displayCount)
    reasons.push('renderer-reported-substantial-picture-loss');
  if (audio === 'mux-timing-verified' && renderer?.audioBuffersPlayed === 0)
    reasons.push('renderer-reported-no-audio-played');
  // LibVLC cannot prove which frame was the last on the screen, so no run reports a verified tail yet.
  const tail = 'unknown' as 'unknown' | 'verified';
  return {
    version: 1,
    mux: delivery?.outputFinished && delivery.remuxExit === 0 ? 'drained' : 'unverified',
    renderer: {
      state: rendererEnded ? 'ended' : (renderer?.endedBy ?? 'unknown'),
      tail,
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

function generationReport(current: Generation, renderer: Probe | undefined, status: string, closedMs: number) {
  const { delivery } = current;
  return {
    generation: current.number,
    openedMs: current.openedMs,
    closedMs,
    status,
    evidence: assessGeneration(delivery, renderer, status),
    renderer: renderer ?? null,
    delivery: delivery ?? null,
    nextWindowOffered: Boolean(current.successorOffered),
    nextWindow: !current.successorOffered
      ? 'not-offered'
      : current.next === null
        ? 'source-av-unverified'
        : 'rendered-tail-unverified',
  };
}

export async function playArchive(options: PlaybackOptions) {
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
  let playback: RecordingSession | undefined;
  let player: ReturnType<typeof startPlayer> | undefined;
  let generation: Generation | undefined;
  let nativeExit: Exit = null;
  let forcedPlayer = false;
  let failure: string | null = null;

  function startPlayer(args: string[], env: NodeJS.ProcessEnv) {
    const child = spawn(host, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env });
    child.stdin.on('error', () => {});
    return { child, exit: workerExit(child), probes: nativeProbes(child.stdout) };
  }

  async function streamArchive(sink: Writable, downstream: AbortSignal, current: Generation) {
    let archive: Archive | undefined;
    let remuxer: { child: ChildProcess; exit: Promise<Exit> } | undefined;
    const delivery: Delivery = {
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
        channel,
        camera,
        signal: active,
        longToken,
        scanToken,
        browserHandoff,
      });
      const opened = await playback.open(current.at, { continuing: current.number > 1, signal: downstream });
      archive = opened;
      delivery.timing = opened.timing;
      delivery.timings.cameraHeadersMs = progress();
      const remux = spawn(ffmpeg, remuxArguments(container), {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      });
      remuxer = { child: remux, exit: workerExit(remux) };
      delivery.remuxDiagnostics = remuxDiagnostics(remux.stderr);
      async function* source() {
        for await (const chunk of opened.media) {
          delivery.timings.firstRemuxInputMs ??= progress();
          delivery.timings.lastRemuxInputMs = progress();
          delivery.remuxInputBytes += chunk.length;
          yield chunk;
        }
        delivery.timings.sourceEofMs = progress();
        delivery.assessment = sourceAssessment(opened.outcome, opened.window);
        delivery.source = delivery.assessment.status;
      }
      async function* received(readable: AsyncIterable<Buffer>) {
        for await (const chunk of readable) {
          delivery.timings.firstRemuxOutputMs ??= progress();
          delivery.timings.lastRemuxOutputMs = progress();
          delivery.remuxOutputBytes += chunk.length;
          yield chunk;
        }
      }
      const processing = AbortSignal.any([active, downstream, opened.signal]);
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
        opened.close();
        await Promise.allSettled(transfers);
        throw error;
      }
      delivery.remuxExit = await remuxer.exit;
      if (delivery.remuxExit !== 0 || opened.outcome.terminal !== 'complete') throw new Error('Incomplete remux');
      const flushed = finished(sink, { readable: false, signal: processing, cleanup: true });
      sink.end();
      await flushed;
      delivery.outputFinished = true;
      delivery.timings.relayFinishedMs = progress();
      current.next = nextRecording(opened.outcome, opened.window, delivery.assessment);
      current.successorOffered = opened.window.next === opened.window.end;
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
      if (remuxer) {
        const closed = await stopWorker(remuxer.child, remuxer.exit, 1900);
        delivery.remuxExit = closed.exit;
        delivery.forcedRemux = closed.forced;
      }
    }
  }

  const reports: ReturnType<typeof generationReport>[] = [];
  try {
    for (let number = 1, nextAt = at; number <= windows; number++) {
      const current: Generation = { number, at: nextAt, openedMs: progress(), next: null };
      generation = current;
      const generationAbort = new AbortController();
      const generationSignal = AbortSignal.any([active, generationAbort.signal]);
      const deadline = setTimeout(() => {
        failure = 'generation-timeout';
        abort.abort();
      }, budget + 10000);
      const stopped = Promise.withResolvers<{ done: true }>();
      const stop = () => {
        stopped.resolve({ done: true });
        current.relay?.close();
        player?.child.stdin.destroy();
      };
      active.addEventListener('abort', stop, { once: true });
      let renderer: Probe | undefined;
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
          player = startPlayer(
            args,
            current.relay ? { ...childEnv, HOMEHUB_ARCHIVE_PROBE_URL: current.relay.url } : childEnv,
          );
          if (!current.relay) current.transfer = streamArchive(player.child.stdin, generationSignal, current);
        } else {
          const { stdin } = player.child;
          const { relay } = current;
          if (!relay) throw new Error('A following window needs its own relay');
          await new Promise<void>((resolve, reject) =>
            stdin.write(relay.url + '\n', error => (error ? reject(error) : resolve())),
          );
        }
        const item = await Promise.race([player.probes.next(), stopped.promise]);
        renderer = item.done ? undefined : item.value;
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
      const report = generationReport(current, renderer, status, progress());
      reports.push(report);
      if (status !== 'source-and-player-ended' || current.next === null || report.evidence.renderer.tail !== 'verified')
        break;
      nextAt = current.next;
    }
  } catch {
    failure ??= active.aborted ? 'cancelled' : 'player-or-control-failure';
  } finally {
    abort.abort();
    generation?.relay?.close();
    if (player) {
      player.child.stdin.destroy();
      const done = await stopWorker(player.child, player.exit, 3000);
      nativeExit = done.exit;
      forcedPlayer = done.forced;
    }
    await playback?.close();
  }
  return {
    container,
    input,
    reports,
    nativeExit,
    forcedPlayer,
    cameraLeaseEnded: playback?.leaseEnded ?? null,
    failure,
    ...(includeRecovery && generation?.recoveryAt !== undefined && { recoveryAt: generation.recoveryAt }),
  };
}

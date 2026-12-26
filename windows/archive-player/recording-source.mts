import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const maxFrame = 4 * 1024 * 1024;

/** A parsed report of the camera service. Every field is checked before it is used. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- The one place that lets such a value be read.
type Report = any;

/** What one archive response delivered, filled while its media is read. */
export interface Outcome {
  inputBytes: number;
  terminal?: 'complete' | 'producer-error' | null;
  /** The Unix second of the window that the producer offers next. */
  next?: number | null;
  receipt?: Report;
  streamError?: string;
  producerError?: string;
}

/** The catalogue window that a response covers, in Unix seconds. The offset is in milliseconds. */
export interface RecordingWindow {
  start: number;
  end: number;
  offset: number;
  next?: number | null;
  scan?: 1 | 4;
}

function streamError(result: Outcome, code: string) {
  result.streamError = code;
  return new Error('The camera sent an incomplete archive stream (' + code + ').');
}

// Unlike the media response, Camera Hub's review lease sends only headers
// and intentionally stays quiet. fetch's inter-chunk deadline is therefore
// the wrong lifetime for this socket. Bound setup and tie ownership to abort.
export function openReviewLease(url: string, signal: AbortSignal, openTimeoutMs = 18_000) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(url, { signal, agent: false }, response => {
      clearTimeout(timeout);
      if (response.statusCode !== 200) {
        response.destroy();
        const error = new Error('Camera Hub rejected the review session (' + response.statusCode + ').');
        reject(Object.assign(error, { status: response.statusCode }));
        return;
      }
      resolve(response);
    });
    const timeout = setTimeout(
      () => request.destroy(new Error('Camera Hub did not open the review session.')),
      openTimeoutMs,
    ).unref();
    request.once('error', reject);
    request.once('close', () => clearTimeout(timeout));
  });
}

// Yield only media from Camera Hub's framed archive response. A transport EOF
// alone cannot distinguish a finished read from a broken upstream connection.
export async function* recordingMedia(body: AsyncIterable<Uint8Array>, result: Outcome) {
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let packet = Buffer.alloc(0);
  let length = 0;
  let position = 0;
  for await (const input of body) {
    const chunk = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    for (let cursor = 0; cursor < chunk.length;) {
      if (result.terminal) throw streamError(result, 'data-after-terminal');
      if (headerBytes < 5) {
        const count = Math.min(5 - headerBytes, chunk.length - cursor);
        chunk.copy(header, headerBytes, cursor, cursor + count);
        headerBytes += count;
        cursor += count;
        if (headerBytes < 5) break;
        length = header.readUInt32BE(1);
        const kind = header.readUInt8(0);
        if (length > maxFrame || (kind !== 77 && length > (kind === 65 ? 4096 : 1024)))
          throw streamError(result, 'oversized-frame');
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
          if (!length) throw streamError(result, 'empty-media');
          result.inputBytes += length;
          yield packet;
          break;
        case 65: // Source receipt
          if (!length || result.receipt) throw streamError(result, 'unexpected-receipt');
          try {
            result.receipt = JSON.parse(packet.toString('utf8'));
          } catch {
            throw streamError(result, 'invalid-receipt');
          }
          if (!result.receipt || typeof result.receipt !== 'object' || Array.isArray(result.receipt)) {
            throw streamError(result, 'invalid-receipt');
          }
          break;
        case 88: {
          // Verified producer terminal, optionally with catalogue continuation.
          const value = packet.toString('ascii');
          if (!result.inputBytes || (length && (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 0xffffffff)))
            throw streamError(result, 'invalid-terminal');
          result.next = length ? Number(value) : null;
          result.terminal = 'complete';
          break;
        }
        case 69:
          result.terminal = 'producer-error';
          result.producerError =
            /^(cameraUnavailable|cameraCancelled|sessionExpired|clipIncomplete|timedOut|unsupported)$/.test(
              packet.toString('ascii'),
            )
              ? packet.toString('ascii')
              : 'invalid-producer-terminal';
          throw streamError(result, 'producer-error');
        default:
          throw streamError(result, 'unknown-frame');
      }
      headerBytes = 0;
    }
  }
  if (headerBytes) throw streamError(result, 'truncated-frame');
  if (result.terminal !== 'complete') throw streamError(result, 'missing-terminal');
}

// This validates the producer's source endpoint. It does not certify the
// interior samples, playback clock or renderer coverage.
export function archiveEpochs(report: Report): { sourceMs: number; presentationMs: number }[] | null {
  if (report?.epochs === undefined) return [];
  if (!Array.isArray(report.epochs) || !report.epochs.length || report.epochs.length > 4) return null;
  let shift = 0,
    lastPresentation = -1;
  for (const point of report.epochs) {
    if (
      !Number.isSafeInteger(point?.sourceMs) ||
      point.sourceMs < 0 ||
      point.sourceMs > 900000 ||
      !Number.isSafeInteger(point.presentationMs) ||
      point.presentationMs <= lastPresentation
    )
      return null;
    const next = point.presentationMs - point.sourceMs;
    if (next <= shift || next > 20000 || next - shift > 5000) return null;
    shift = next;
    lastPresentation = point.presentationMs;
  }
  return report.epochs.map(({ sourceMs, presentationMs }: Report) => ({ sourceMs, presentationMs }));
}

const edgeToleranceMs = 1500;
const audioGapBudgetMs = 80;
const maxPublishedDurationMs = 900000 + 20000 + 300;
const uint32Max = 0xffffffff;
const coverageKeys = [
  'sourceStartMs',
  'sourceEndMs',
  'sourceUniqueMs',
  'sourceLargestGapMs',
  'presentationStartMs',
  'presentationEndMs',
  'presentationMs',
  'repeatedSourceMs',
  'intervals',
] as const;
const trackKeys = ['timescale', 'firstTick', 'endTick', 'lastDuration', 'samples', 'largestGap'] as const;
const sourceTimingKeys = ['videoGaps', 'lateVideo', 'audioDrops'] as const;
const inputKeys = [
  'videoPackets',
  'audioPackets',
  'audioBeforeAnchor',
  'audioOutsideClip',
  'audioRelativeClock',
  'audioStaging',
  'audioNoTrack',
  'audioInvalid',
  'audioMuxCandidates',
] as const;
const stageKeys = ['overflowPackets', 'overflowSamples', 'unconfirmedPackets', 'unconfirmedSamples'] as const;
const audioAccountKeys = [
  'rate',
  'inputPackets',
  'inputSamples',
  'writtenPackets',
  'writtenSamples',
  'beforeOriginSamples',
  'invalidClockSamples',
  'overlapDroppedPackets',
  'overlapDroppedSamples',
  'overlapTicks',
  'quantizedShiftTicks',
  'gapTicks',
  'encodeFailureSamples',
] as const;

type Numbers<Key extends string> = Record<Key, number>;
type Track = Numbers<(typeof trackKeys)[number]> & { durationTicks?: number };
type SourceTiming = Numbers<(typeof sourceTimingKeys)[number]>;
type InputEvidence = Numbers<(typeof inputKeys)[number]> & {
  audioBeforeAnchorClocked?: number;
  audioOutsideWindow?: number;
  audioBeforeAnchorLastEndMs: number | null;
};
/** The status, its reason and the measurements behind it. */
type AudioAssessment = { status: string; reason?: string; [measurement: string]: unknown };

function safeNumbers<Key extends string>(
  input: Report,
  keys: readonly Key[],
  maximum = Number.MAX_SAFE_INTEGER,
): Numbers<Key> | null {
  if (!input || !keys.every(key => Number.isSafeInteger(input[key]) && input[key] >= 0 && input[key] <= maximum))
    return null;
  return Object.fromEntries(keys.map(key => [key, input[key]])) as Numbers<Key>;
}

function audioAccounting(report: Report, input: InputEvidence, audio: Track, gaps: number) {
  const count = input.audioBeforeAnchor + input.audioOutsideClip + input.audioMuxCandidates;
  // Staging is a route event. A staged packet subsequently passed to the mux
  // already appears in audioMuxCandidates and must not be counted again.
  if (count !== input.audioPackets || input.audioStaging > input.audioMuxCandidates) return false;
  const account = safeNumbers(report.audioAccounting, audioAccountKeys);
  if (!account) return false;
  return (
    account.rate === audio.timescale &&
    account.inputPackets === input.audioMuxCandidates &&
    account.inputPackets === account.writtenPackets &&
    account.writtenPackets === audio.samples &&
    account.writtenSamples === audio.durationTicks &&
    account.inputSamples === account.writtenSamples &&
    account.gapTicks === gaps &&
    !account.beforeOriginSamples &&
    !account.invalidClockSamples &&
    account.quantizedShiftTicks / account.inputPackets <= Math.ceil(account.rate / 1000) &&
    !account.overlapDroppedPackets &&
    !account.overlapDroppedSamples &&
    !account.overlapTicks &&
    !account.encodeFailureSamples
  );
}

function assessAudio(
  report: Report,
  video: Track | null,
  audio: Track | null,
  source: SourceTiming | null,
  input: InputEvidence | null,
): AudioAssessment {
  const observed = report?.audioSeen === true || (input?.audioPackets ?? 0) > 0;
  if (!audio || !audio.timescale || !audio.samples || !audio.lastDuration || audio.endTick <= audio.firstTick) {
    return observed
      ? { status: 'missing', reason: 'audio-observed-without-usable-track' }
      : { status: 'unknown', reason: 'audio-presence-unverified' };
  }
  const ms = (ticks: number, track: Track) => (ticks * 1000) / track.timescale;
  const gapMs = ms(audio.largestGap, audio);
  if (!video?.timescale || !video.samples || !video.lastDuration || video.endTick <= video.firstTick) {
    return { status: 'unknown', reason: 'missing-video-timing', gapMs };
  }
  const onsetDeltaMs = ms(audio.firstTick, audio) - ms(video.firstTick, video);
  const tailDeltaMs = ms(audio.endTick, audio) - ms(video.endTick, video);
  const timing = { gapMs, onsetDeltaMs, tailDeltaMs, sourceDrops: source?.audioDrops ?? null };
  const stage = report.audioStageDrops;
  const stageDrops = safeNumbers(stage, stageKeys);
  if (input && (input.audioNoTrack > 0 || input.audioInvalid > 0 || input.audioRelativeClock > 0)) {
    return { status: 'degraded', reason: 'unusable-source-audio-packets', ...timing };
  }
  if (
    (source && source.audioDrops > 0) ||
    (stageDrops && (stageDrops.overflowPackets > 0 || stageDrops.unconfirmedPackets > 0)) ||
    gapMs > audioGapBudgetMs ||
    Math.abs(onsetDeltaMs) > 120 ||
    Math.abs(tailDeltaMs) > 250
  ) {
    return { status: 'degraded', reason: 'audio-drops-or-timing-gap', ...timing };
  }
  if (
    !source ||
    report.timing.version !== 1 ||
    report.timing.source.absolute !== true ||
    report.audioSeen !== true ||
    !input ||
    audio.durationTicks === undefined ||
    !report.audioAccounting
  ) {
    return { status: 'unknown', reason: 'source-audio-accounting-unavailable', ...timing };
  }
  if (
    (input.audioBeforeAnchorClocked ?? 0) > input.audioBeforeAnchor ||
    (input.audioOutsideWindow ?? 0) > input.audioOutsideClip ||
    (input.audioBeforeAnchor > 0 &&
      (input.audioBeforeAnchorClocked !== input.audioBeforeAnchor ||
        !Number.isSafeInteger(report.firstMs) ||
        input.audioBeforeAnchorLastEndMs === null ||
        input.audioBeforeAnchorLastEndMs > report.firstMs)) ||
    (input.audioOutsideClip > 0 && input.audioOutsideWindow !== input.audioOutsideClip)
  ) {
    return { status: 'unknown', reason: 'unverified-audio-window-routing', ...timing };
  }
  const span = audio.endTick - audio.firstTick;
  const gaps = span - audio.durationTicks;
  if (
    (stage !== undefined && (!stageDrops || stageDrops.overflowSamples || stageDrops.unconfirmedSamples)) ||
    audio.timescale > uint32Max ||
    audio.samples > uint32Max ||
    audio.lastDuration > uint32Max ||
    audio.durationTicks - audio.lastDuration < audio.samples - 1 ||
    (audio.samples === 1 && audio.durationTicks !== audio.lastDuration) ||
    gaps < audio.largestGap ||
    (gaps > 0 && (!audio.largestGap || gaps / audio.largestGap > audio.samples - 1)) ||
    ms(audio.endTick, audio) > maxPublishedDurationMs ||
    report.audioMs !== Math.floor(ms(audio.durationTicks, audio)) ||
    !audioAccounting(report, input, audio, gaps)
  ) {
    return { status: 'unknown', reason: 'inconsistent-audio-accounting', ...timing };
  }
  const internalGapMs = ms(gaps, audio);
  const coverage = { ...timing, packetCount: audio.samples, coveredMs: ms(audio.durationTicks, audio), internalGapMs };
  // Without independent audio proof the window has one cumulative budget for
  // missing intervals, even if no single interval exceeds that budget.
  if (internalGapMs > audioGapBudgetMs) {
    return { status: 'degraded', reason: 'audio-interior-coverage-deficit', ...coverage };
  }
  return { status: 'mux-timing-verified', ...coverage };
}

function coverageReceipt(report: Report) {
  const value = report?.videoCoverage;
  if (value?.version !== 1 || typeof value.overflow !== 'boolean') return null;
  const numeric = safeNumbers(value, coverageKeys);
  if (
    !numeric ||
    numeric.intervals > 256 ||
    numeric.sourceEndMs > maxPublishedDurationMs ||
    numeric.presentationEndMs > maxPublishedDurationMs
  )
    return null;
  return { version: 1, ...numeric, overflow: value.overflow };
}

function scanReceipt(report: Report, duration: number) {
  const raw = report?.scan;
  if (
    raw?.version !== 1 ||
    raw.requestedSpeed !== 4 ||
    raw.pacing !== 'source-gop' ||
    raw.audio !== 'muted' ||
    !Array.isArray(raw.spans) ||
    !raw.spans.length ||
    raw.spans.length > 32
  )
    return null;
  const nums = safeNumbers(raw, ['firstSourceMs', 'lastSourceMs', 'skippedSourceMs']);
  if (
    !nums ||
    nums.lastSourceMs < nums.firstSourceMs ||
    nums.lastSourceMs >= duration ||
    nums.skippedSourceMs > nums.lastSourceMs - nums.firstSourceMs
  )
    return null;
  const spans: Numbers<'sourceMs' | 'presentationMs'>[] = [];
  for (const point of raw.spans) {
    const entry = safeNumbers(point, ['sourceMs', 'presentationMs']);
    const previous = spans.at(-1);
    if (
      !entry ||
      entry.sourceMs > nums.lastSourceMs ||
      entry.presentationMs > entry.sourceMs ||
      (previous
        ? entry.sourceMs <= previous.sourceMs ||
          entry.presentationMs <= previous.presentationMs ||
          entry.presentationMs - previous.presentationMs > entry.sourceMs - previous.sourceMs
        : entry.sourceMs !== nums.firstSourceMs || entry.presentationMs !== nums.firstSourceMs)
    )
      return null;
    spans.push(entry);
  }
  const tail = spans.at(-1);
  if (!tail || tail.sourceMs - tail.presentationMs !== nums.skippedSourceMs) return null;
  const stop: string | null = [
    'verified-window-boundary',
    'sequence-or-clock-discontinuity',
    'scan-outside-window',
    'scan-skipped-indexed-clip',
    'scan-omission-without-idr',
    'scan-span-limit',
    'scan-format-changed',
    'unverified-scan-cadence',
    'scan-video-silence',
    'scan-deadline',
    'scan-bridge-disconnected',
  ].includes(raw.stop)
    ? raw.stop
    : null;
  const observedMs: number | null =
    Number.isSafeInteger(raw.observedMs) && Math.abs(raw.observedMs) <= 900000 ? raw.observedMs : null;
  return { version: 1, requestedSpeed: 4, pacing: 'source-gop', audio: 'muted', ...nums, spans, stop, observedMs };
}

export function sourceAssessment(outcome: Outcome, window: RecordingWindow) {
  const report = outcome.receipt;
  const { start, end, offset } = window;
  const durationMs = (end - start) * 1000;
  const sample = Object.fromEntries(
    ['firstMs', 'lastMs', 'videoMs', 'maxGapMs'].map(key => [
      key,
      Number.isSafeInteger(report?.[key]) && report[key] >= 0 ? report[key] : null,
    ]),
  );
  const videoCoverage = coverageReceipt(report);
  const epochs = archiveEpochs(report);
  const videoTrack = safeNumbers(report?.timing?.video, trackKeys);
  const audioTrack: Track | null = safeNumbers(report?.timing?.audio, trackKeys);
  const durationTicks = report?.timing?.audio?.durationTicks;
  if (audioTrack && Number.isSafeInteger(durationTicks) && durationTicks > 0) audioTrack.durationTicks = durationTicks;
  const input = report?.inputEvidence;
  const inputCounts = input?.version === 1 ? safeNumbers(input, inputKeys, uint32Max) : null;
  const sourceTiming = safeNumbers(report?.timing?.source, sourceTimingKeys, uint32Max);
  const relativeOffset = (value: Report): number | null =>
    Number.isSafeInteger(value) && value >= 0 && value < 900000 ? value : null;
  const inputEvidence = inputCounts
    ? {
        version: 1,
        ...inputCounts,
        firstVideoOffsetMs: relativeOffset(input.firstVideoOffsetMs),
        lastVideoOffsetMs: relativeOffset(input.lastVideoOffsetMs),
        ...safeNumbers(input, ['audioBeforeAnchorClocked', 'audioOutsideWindow'], uint32Max),
        audioBeforeAnchorLastEndMs:
          Number.isSafeInteger(input.audioBeforeAnchorLastEndMs) && Math.abs(input.audioBeforeAnchorLastEndMs) < 2000000
            ? input.audioBeforeAnchorLastEndMs
            : null,
      }
    : null;
  const scan = window.scan === 4 ? scanReceipt(report, durationMs) : null;
  const evidence = {
    version: 3,
    durationMs,
    requestedOffsetMs: offset,
    ...sample,
    trackTimingUnit: 'ticks',
    videoTrack,
    audioTrack,
    videoCoverage,
    epochs,
    producer: { terminal: outcome.terminal ?? null, framed: outcome.terminal === 'complete' && !outcome.streamError },
    audio: scan
      ? { status: 'intentionally-muted', reason: 'sampled-scan' }
      : assessAudio(report, videoTrack, audioTrack, sourceTiming, inputEvidence),
    ...(sourceTiming && { sourceTiming }),
    ...(inputEvidence && { inputEvidence }),
    ...(window.scan === 4 && { scan }),
  };
  const gaps: { internalSourceGapMs?: number; internalPresentationGapMs?: number } = {};
  const result = (status: string, reason: string) => ({
    status,
    reason,
    ...evidence,
    ...gaps,
    video: {
      status:
        status === 'source-complete'
          ? 'source-video-complete'
          : status === 'source-scan-ended'
            ? 'sampled'
            : 'unverified',
    },
  });
  if (outcome.terminal === 'producer-error') return result('producer-error', 'producer-terminal-error');
  if (outcome.terminal !== 'complete' || outcome.streamError) return result('truncated', 'terminal-or-frame-invalid');
  if (!report) return result('missing-receipt', 'missing-source-receipt');
  if (window.scan === 4) {
    return report.speed === 4 &&
      report.start === start &&
      report.reason === 'finished' &&
      outcome.next === null &&
      evidence.scan?.stop === 'verified-window-boundary' &&
      (evidence.scan.observedMs ?? 0) >= durationMs &&
      evidence.scan.spans.length > 1
      ? result('source-scan-ended', 'sampled-window-ended')
      : result('invalid-coverage', 'unverified-scan-receipt');
  }
  if (!epochs || epochs.some(point => point.sourceMs >= durationMs))
    return result('invalid-epoch-map', 'invalid-epoch-map');
  const finalEpoch = epochs.at(-1);
  const shift = finalEpoch ? finalEpoch.presentationMs - finalEpoch.sourceMs : 0;
  if (
    report.start !== start ||
    report.speed !== 1 ||
    report.reason !== (outcome.next === null ? 'finished' : 'continuation') ||
    !Number.isSafeInteger(report.firstMs) ||
    report.firstMs < offset ||
    !Number.isSafeInteger(report.lastMs) ||
    report.lastMs <= report.firstMs ||
    report.lastMs >= durationMs ||
    !Number.isSafeInteger(report.videoMs) ||
    report.videoMs <= 0 ||
    report.videoMs > durationMs + shift + edgeToleranceMs
  ) {
    return result('invalid-coverage', 'receipt-window-mismatch');
  }
  if (report.firstMs - offset > 3500) return result('partial-coverage', 'late-source-onset');
  if (durationMs - report.lastMs > edgeToleranceMs) return result('partial-coverage', 'early-source-tail');
  if (report.videoCoverage !== undefined || epochs.length) {
    const v = videoCoverage;
    if (
      !v ||
      v.overflow ||
      !v.intervals ||
      !videoTrack ||
      videoTrack.timescale !== 90000 ||
      !report.timing?.source?.absolute ||
      v.presentationStartMs !== report.firstMs ||
      v.presentationMs !== report.videoMs ||
      v.presentationEndMs <= v.presentationStartMs ||
      v.presentationEndMs - v.presentationStartMs < v.presentationMs ||
      v.sourceStartMs > report.firstMs ||
      v.sourceStartMs < offset ||
      v.sourceEndMs <= report.lastMs ||
      v.sourceEndMs > durationMs + 300 ||
      v.presentationEndMs <= report.lastMs + shift ||
      v.presentationEndMs > report.lastMs + shift + 300 ||
      v.sourceUniqueMs <= 0 ||
      v.sourceUniqueMs > v.sourceEndMs - v.sourceStartMs ||
      v.repeatedSourceMs !== v.presentationMs - v.sourceUniqueMs ||
      v.sourceLargestGapMs > v.sourceEndMs - v.sourceStartMs - v.sourceUniqueMs ||
      videoTrack.firstTick !== 0 ||
      videoTrack.endTick !== (v.presentationEndMs - v.presentationStartMs) * 90
    ) {
      return result('invalid-coverage', 'unverified-source-intervals');
    }
    gaps.internalSourceGapMs = v.sourceEndMs - v.sourceStartMs - v.sourceUniqueMs;
    gaps.internalPresentationGapMs = v.presentationEndMs - v.presentationStartMs - v.presentationMs;
    if (v.sourceLargestGapMs > edgeToleranceMs || gaps.internalSourceGapMs > edgeToleranceMs) {
      return result('partial-coverage', 'source-interior-gaps');
    }
    if (gaps.internalPresentationGapMs > edgeToleranceMs)
      return result('partial-coverage', 'presentation-interior-gaps');
    if (report.timing.source.lateVideo > 0) return result('partial-coverage', 'unaccounted-video-frames');
  } else if (report.lastMs - report.firstMs - report.videoMs > edgeToleranceMs) {
    return result('partial-coverage', 'legacy-sample-span-deficit');
  }
  const stop = report.nativeStop;
  if (
    stop &&
    (!['window-end', 'unattributed'].includes(stop.category) ||
      !Number.isSafeInteger(stop.observedMs) ||
      stop.observedMs < durationMs ||
      stop.previousMs !== report.lastMs)
  ) {
    return result('unexpected-source-boundary', 'producer-stop-outside-window-contract');
  }
  return result('source-complete', 'validated-source-window');
}

export function sourceCompletion(outcome: Outcome, window: RecordingWindow) {
  return sourceAssessment(outcome, window).status;
}

export function sourceRecoverySecond({
  outcome,
  window,
  timing,
}: {
  outcome: Outcome;
  window: RecordingWindow;
  timing: { sourceClockAbsolute: boolean };
}) {
  const { receipt, terminal, streamError, inputBytes, producerError } = outcome;
  const validTerminal =
    (terminal === 'complete' &&
      !streamError &&
      receipt?.reason === (outcome.next === null ? 'finished' : 'continuation')) ||
    (terminal === 'producer-error' &&
      streamError === 'producer-error' &&
      ['clipIncomplete', 'cameraUnavailable'].includes(producerError ?? '') &&
      receipt?.reason === producerError);
  // The receipt is for the source, not a claim about the last rendered frame.
  if (
    !validTerminal ||
    !timing.sourceClockAbsolute ||
    !inputBytes ||
    receipt?.start !== window.start ||
    receipt.speed !== 1 ||
    !Number.isSafeInteger(receipt.videoMs) ||
    receipt.videoMs <= 0 ||
    !Number.isSafeInteger(receipt.firstMs) ||
    receipt.firstMs < window.offset ||
    !Number.isSafeInteger(receipt.lastMs) ||
    receipt.lastMs <= receipt.firstMs ||
    receipt.lastMs >= (window.end - window.start) * 1000
  )
    return undefined;
  const epochs = archiveEpochs(receipt);
  if (!epochs || epochs.some(point => point.sourceMs >= (window.end - window.start) * 1000)) return undefined;
  return window.start + Math.floor(receipt.lastMs / 1000);
}

export function nextRecording(
  outcome: Outcome,
  window: RecordingWindow,
  assessment: { status: string; audio: { status: string } } = sourceAssessment(outcome, window),
) {
  if (assessment.status !== 'source-complete' || assessment.audio.status !== 'mux-timing-verified') return null;
  // The header is only an offer. The terminal may contradict it (e.g. a
  // worker opened only the first clip of a planned multi-clip window).
  if (window.next !== window.end || (outcome.next !== null && outcome.next !== window.next)) return null;
  return window.next * 1000;
}

export async function openRecordingSession({
  port,
  channel,
  camera,
  signal,
  longToken,
  scanToken,
  browserHandoff = false,
}: {
  port: number;
  /** The position in the camera list, from one. The camera's layout identity is used when it is given. */
  channel?: number | undefined;
  camera?: string | undefined;
  signal: AbortSignal;
  longToken?: string | undefined;
  scanToken?: string | undefined;
  browserHandoff?: boolean;
}) {
  const origin = 'http://127.0.0.1:' + port;
  const consumer = new AbortController();
  const active = AbortSignal.any([signal, consumer.signal]);
  const request = async (path: string, limits = active, headers?: Record<string, string>) => {
    const response = await fetch(origin + path, { redirect: 'error', signal: limits, ...(headers && { headers }) });
    if (response.ok) return response;
    await response.body?.cancel();
    throw new Error('Camera Hub rejected an archive request (' + response.status + ').');
  };
  const list = await request('/api/cameras', AbortSignal.any([active, AbortSignal.timeout(8000)]));
  const { cameras }: Report = await list.json();
  const selected = camera ? cameras?.find((item: Report) => item.layoutId === camera) : cameras?.[(channel ?? 0) - 1];
  const id = selected?.id;
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new Error('This camera is unavailable.');
  const owner = randomUUID();
  const device = '/api/devices/' + id;
  const leaseUrl = origin + device + '/session?mode=archive&view=' + owner;
  // Closing the browser request races the service's release of its reader.
  // Only retry a conflict, with the same owner and a finite cancellable budget.
  const waits = browserHandoff ? [300, 700] : [];
  async function openLease() {
    for (;;) {
      try {
        return await openReviewLease(leaseUrl, active);
      } catch (error) {
        const wait = waits.shift();
        if (wait === undefined || (error as { status?: number }).status !== 409) throw error;
        await delay(wait, undefined, { signal: active });
      }
    }
  }
  const lease = await openLease();
  let leaseEnded: 'cancelled' | 'peer-closed' | null = null;
  let current: AbortController | undefined;
  const closed = (async () => {
    try {
      for await (const _ of lease) {
        /* The archive lease has no media. */
      }
    } catch {
      /* The media reader observes the same cancellation below. */
    } finally {
      leaseEnded = active.aborted ? 'cancelled' : 'peer-closed';
      consumer.abort();
    }
  })();
  return {
    get leaseEnded() {
      return leaseEnded;
    },
    signal: active,
    async open(
      at: number,
      { continuing = false, signal: readSignal }: { continuing?: boolean; signal?: AbortSignal } = {},
    ) {
      active.throwIfAborted();
      readSignal?.throwIfAborted();
      if (current) throw new Error('The previous archive response is still active.');
      const mediaAbort = (current = new AbortController());
      const streamSignal = AbortSignal.any([active, mediaAbort.signal, ...(readSignal ? [readSignal] : [])]);
      function close() {
        mediaAbort.abort();
        if (current === mediaAbort) current = undefined;
      }
      try {
        const archive = device + '/archive';
        const catalogue: Report = await (
          await request(archive + '?at=' + Math.floor(at / 1000) + '&view=' + owner, streamSignal)
        ).json();
        const entry = catalogue.match;
        if (
          !entry ||
          !Number.isSafeInteger(entry.start) ||
          entry.start < 1 ||
          entry.start > 0xffffffff ||
          !Number.isSafeInteger(entry.duration) ||
          entry.duration < 1 ||
          entry.duration > 900 ||
          at < entry.start * 1000 ||
          at >= (entry.start + entry.duration) * 1000 ||
          (continuing && (catalogue.catalogStatus !== 'complete' || entry.start * 1000 !== at))
        ) {
          throw new Error('The selected time has no verified catalogue entry.');
        }
        const offset = at - entry.start * 1000;
        const query = new URLSearchParams({
          view: owner,
          stream: '1',
          continuous: '1',
          offset: String(offset),
          ...(scanToken && { speed: '4' }),
        });
        const response = await request(archive + '/' + entry.start + '?' + query, streamSignal, {
          'x-camera-archive-trace': '1',
          'x-camera-archive-companion': '1',
          ...(longToken && { 'x-camera-archive-long-native': longToken }),
          ...(scanToken && { 'x-camera-archive-scan-four': scanToken }),
        });
        if (
          (scanToken && response.headers.get('x-camera-native-scan') !== '4') ||
          !response.body ||
          !/^video\/mp4(?:$|;)/i.test(response.headers.get('x-camera-video-type') ?? '')
        ) {
          await response.body?.cancel();
          throw new Error('Unexpected camera media format.');
        }
        const startHeader = response.headers.get('x-camera-start-offset');
        const endHeader = response.headers.get('x-camera-run-end');
        const borders = (response.headers.get('x-camera-native-borders') ?? '')
          .split(',')
          .filter(value => /^\d{1,3}$/.test(value))
          .map(Number);
        const declared =
          /^\d{1,10}$/.test(endHeader ?? '') &&
          Number(endHeader) >= entry.start + entry.duration &&
          Number(endHeader) <= entry.start + 900
            ? Number(endHeader)
            : null;
        const offered = /^1:([1-9]\d{0,9}):([1-9]\d{0,2})$/.exec(response.headers.get('x-camera-next-window') ?? '');
        const window: RecordingWindow = {
          start: entry.start,
          offset,
          end: declared ?? entry.start + entry.duration,
          scan: scanToken ? 4 : 1,
          next:
            catalogue.catalogStatus === 'complete' && offered && Number(offered[1]) <= 0xffffffff
              ? Number(offered[1])
              : null,
        };
        const outcome: Outcome = { inputBytes: 0, terminal: null, next: null, receipt: null };
        return {
          outcome,
          window,
          media: recordingMedia(response.body, outcome),
          signal: streamSignal,
          timing: {
            requestedOffsetMs: offset,
            sourceClockAbsolute: response.headers.get('x-camera-source-clock') === 'absolute',
            firstSourceOffsetMs: /^\d{1,6}$/.test(startHeader ?? '') ? Number(startHeader) : null,
            runDurationMs: (window.end - window.start) * 1000,
            catalogueStatus: ['complete', 'stale', 'partial'].includes(catalogue.catalogStatus)
              ? catalogue.catalogStatus
              : null,
            indexedBorderOffsetsMs: borders.map(seconds => seconds * 1000),
          },
          close,
        };
      } catch (error) {
        close();
        throw error;
      }
    },
    async close() {
      consumer.abort();
      await closed;
    },
  };
}

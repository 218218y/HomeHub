// The playback controller may join independent windows only after verifying
// the receipt and the muxed track timing. Never trust a header by itself.
export const boundaryTolerance = 0.075;

/** @typedef {{start: number, duration: number}} WindowBounds */
/** @typedef {{terminal?: string, next?: number | undefined, report?: unknown}} Completion */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is number} */
function uint(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
/** @param {unknown} value */
function readTrack(value) {
  if (!record(value)) return;
  const { firstTick, endTick, lastDuration, largestGap, timescale } = value;
  if (
    !uint(firstTick) ||
    !uint(endTick) ||
    !uint(lastDuration) ||
    !uint(largestGap) ||
    !uint(timescale) ||
    timescale === 0 ||
    lastDuration === 0 ||
    endTick - firstTick < lastDuration
  )
    return;
  const ms = (/** @type {number} */ tick) => (tick * 1000) / timescale;
  return {
    first: ms(firstTick),
    last: ms(endTick - lastDuration),
    end: ms(endTick),
    gap: ms(largestGap),
    duration: ms(lastDuration),
  };
}

/** @param {number} end @param {Completion} completion @param {WindowBounds} batch @param {number} offset */
export function verifiedWindow(end, completion, batch, offset) {
  const { report } = completion;
  if (!record(report)) return 'missing-report';
  const { firstMs, lastMs, maxGapMs } = report;
  if (
    report.start !== batch.start ||
    report.speed !== 1 ||
    !uint(maxGapMs) ||
    !uint(lastMs) ||
    !uint(firstMs) ||
    lastMs < firstMs
  )
    return 'invalid-report';
  if (
    completion.terminal !== 'complete' ||
    (completion.next !== undefined && completion.next !== end) ||
    report.reason !== (completion.next === undefined ? 'finished' : 'continuation')
  )
    return 'terminal-mismatch';
  if (firstMs !== Math.round(offset * 1000)) return 'first-pts-mismatch';
  if (maxGapMs > 300) return 'source-gap';
  const { timing } = report;
  if (!record(timing) || timing.version !== 1) return 'missing-fragment-timing';
  if (timing.compressedMs || timing.segmentShiftMs) return 'clock-adjusted';
  if (timing.indexedMs !== batch.duration * 1000 || (timing.ackMs !== null && timing.ackMs !== timing.indexedMs))
    return 'duration-mismatch';
  const track = readTrack(timing.video);
  if (!track || track.first !== 0 || track.duration > 300 || track.gap > boundaryTolerance * 1000)
    return 'missing-fragment-timing';
  if (Math.abs(firstMs + track.end - (end - batch.start) * 1000) > boundaryTolerance * 1000)
    return 'fragment-end-boundary';
  if (Math.abs(firstMs + track.last - lastMs) > boundaryTolerance * 1000) return 'last-pts-boundary';
  if (report.audioSeen || timing.audio) {
    const audio = readTrack(timing.audio);
    if (
      !audio ||
      audio.first > boundaryTolerance * 1000 ||
      audio.gap > boundaryTolerance * 1000 ||
      Math.abs(audio.end - track.end) > boundaryTolerance * 1000
    )
      return 'audio-coverage';
  }
  const source = timing.source;
  if (source !== undefined && !record(source)) return 'source-timing-unverified';
  if (source?.videoGaps) return 'source-gap';
  if (source?.lateVideo || source?.audioDrops) return 'source-timing-unverified';
  return 'validated';
}

/** @param {string | null} header @param {number} end @param {Completion} completion @param {WindowBounds} batch @param {number} offset */
export function nextWindow(header, end, completion, batch, offset) {
  if (!header) return { reason: 'no-offer' };
  const match = /^([12]):(\d{1,10}):(\d{1,3})$/.exec(header);
  if (
    !match ||
    Number(match[2]) !== end ||
    end <= batch.start ||
    end > 0xffffffff ||
    Number(match[3]) < 1 ||
    Number(match[3]) > 900
  )
    return { reason: 'invalid-offer' };
  const reason = verifiedWindow(end, completion, batch, offset);
  const timing = record(completion.report) ? completion.report.timing : undefined;
  const progressive = record(timing) && record(timing.source) && timing.source.absolute === true;
  return { reason, next: reason === 'validated' ? { start: end, duration: Number(match[3]), progressive } : undefined };
}

/** @param {Uint8Array | undefined} previous @param {Uint8Array} incoming */
export function identicalInit(previous, incoming) {
  return (
    previous !== undefined &&
    previous.length === incoming.length &&
    previous.every((value, index) => value === incoming[index])
  );
}

const sourceToleranceMs = 150;
const maxSourceGapMs = 300;
// A scan sends only some of the keyframes, so its last picture precedes the end
// of the files by up to this much. The native reader accepts the same tail.
const scanTailMs = 13500;

/**
 * @typedef {{firstTick: number, endTick: number, largestGap: number, timescale: number}} Track
 * @typedef {{
 *   version: number, video: Track | null, audio: Track | null, compressedMs: number, segmentShiftMs: number,
 *   source?: {videoGaps: number, lateVideo: number, audioDrops: number}
 * }} Timing
 * @typedef {{
 *   start: number, speed: number, reason: string, firstMs: number, lastMs: number, maxGapMs: number,
 *   audioSeen: boolean, timing?: Timing
 * }} Report What the server says it delivered. Every number is checked before it is used.
 * @typedef {{
 *   unverified?: true, nextCandidate?: number, verifiedTail?: number, lateLandingMs?: number,
 *   gapStart?: number, verifiedEnd?: number
 * }} Boundary
 */

/** @param {Track | null} track */
function trackRange(track) {
  if (
    !track ||
    !(
      /** @type {const} */ (['firstTick', 'endTick', 'largestGap', 'timescale']).every(
        key => Number.isSafeInteger(track[key]) && track[key] >= 0,
      )
    ) ||
    !track.timescale ||
    track.endTick <= track.firstTick
  )
    return;
  return {
    endMs: (1000 * (track.endTick - track.firstTick)) / track.timescale,
    gapMs: (1000 * track.largestGap) / track.timescale,
  };
}

/**
 * A scan is not a copy of the recording and is never judged as one. It has
 * covered its window when its last keyframe is as close to the end as the
 * camera's own sampling allows. It may also end after an earlier file.
 * @param {{start: number}} batch
 * @param {number} candidate
 * @param {Report} report
 * @returns {Boundary}
 */
function scanBoundary(batch, candidate, report) {
  const endMs = (candidate - batch.start) * 1000;
  if (report.lastMs < endMs - scanTailMs) return { unverified: true, nextCandidate: candidate };
  // The next file may already be on the screen when the camera stops.
  return { verifiedEnd: Math.max(candidate, batch.start + Math.floor(report.lastMs / 1000)) };
}

// X closes a read command. The source timestamps and, when supplied, the
// muxed track ranges determine whether that command actually covered its end.
/**
 * @param {{start: number}} batch
 * @param {number} windowEnd
 * @param {number} requestedOffset
 * @param {import('./archive-stream.js').Completion} completion
 * @param {number} [speed] The rate at which the camera itself read the files.
 * @returns {Boundary | undefined}
 */
export function archiveBoundary(batch, windowEnd, requestedOffset, completion, speed = 1) {
  if (completion.terminal !== 'complete') return;
  const candidate = completion.next ?? windowEnd;
  if (!Number.isSafeInteger(candidate) || candidate <= batch.start || candidate > windowEnd)
    return { unverified: true };
  /** @type {Boundary} */
  const unknown = { unverified: true, nextCandidate: candidate };
  const report = /** @type {Report | undefined} */ (/** @type {unknown} */ (completion.report));
  if (
    !report ||
    report.start !== batch.start ||
    report.speed !== speed ||
    report.reason !== (completion.next === undefined ? 'finished' : 'continuation') ||
    !(
      /** @type {const} */ (['firstMs', 'lastMs', 'maxGapMs']).every(
        key => Number.isSafeInteger(report[key]) && report[key] >= 0,
      )
    ) ||
    report.lastMs < report.firstMs
  )
    return unknown;
  if (speed > 1) return scanBoundary(batch, candidate, report);
  if (report.maxGapMs > maxSourceGapMs) return unknown;

  const lateLandingMs = report.firstMs - requestedOffset * 1000;
  const endMs = (candidate - batch.start) * 1000;
  let coveredMs = report.lastMs;
  const timing = report.timing;
  if (timing) {
    const track = trackRange(timing.video);
    if (
      timing.version !== 1 ||
      !track ||
      track.gapMs > maxSourceGapMs ||
      timing.compressedMs ||
      timing.segmentShiftMs ||
      timing.source?.videoGaps ||
      timing.source?.lateVideo ||
      timing.source?.audioDrops
    )
      return unknown;
    const audio = trackRange(timing.audio);
    if (
      (report.audioSeen || timing.audio) &&
      (!audio || audio.gapMs > maxSourceGapMs || Math.abs(audio.endMs - track.endMs) > 250)
    )
      return unknown;
    // The final sample covers a small interval after its PTS. A long muxed
    // sample alone cannot account for an absent tail of the source.
    coveredMs = Math.min(report.lastMs + sourceToleranceMs, report.firstMs + track.endMs);
  }
  if (coveredMs > endMs + sourceToleranceMs) return unknown;
  if (lateLandingMs > sourceToleranceMs) {
    return timing?.video?.firstTick === 0 && coveredMs >= endMs - sourceToleranceMs && candidate === windowEnd
      ? { ...unknown, verifiedTail: windowEnd, lateLandingMs }
      : unknown;
  }
  if (coveredMs < endMs - sourceToleranceMs)
    return { gapStart: batch.start + coveredMs / 1000, nextCandidate: candidate };
  return candidate === windowEnd ? { verifiedEnd: windowEnd } : unknown;
}

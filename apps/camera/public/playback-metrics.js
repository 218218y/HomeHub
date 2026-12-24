// Accounting for one playback attempt: watch time, freezes and failure totals.
/**
 * @typedef {{
 *   path: string, queueMs: number | null, firstFrameMs: number | null, attempts: number,
 *   freezeCount: number, freezeMs: number, watchMs: number,
 *   stalledSince: number | null, playingSince: number | null,
 *   stalledMedia: unknown, reason: string | null, peakPendingBytes?: number
 * }} Attempt
 * @typedef {{watchMs: number, freezeMs: number, freezeCount: number, peakPendingBytes: number, failures: Record<string, number>}} Totals
 */

/** @param {{attempt?: Attempt | null, player?: {video?: HTMLVideoElement, metrics?: object} | null}} camera */
export function playbackMetrics(camera) {
  const { attempt, player } = camera;
  if (!attempt) return null;
  const video = player?.video;
  const ranges = video?.buffered;
  /** @type {number | null} */
  let bufferedWindowMs = null;
  /** @type {number | null} */
  let bufferLagMs = null;
  if (video && ranges?.length) {
    const edge = ranges.end(ranges.length - 1);
    bufferedWindowMs = Math.round((edge - ranges.start(0)) * 1000);
    bufferLagMs = Math.max(0, Math.round((edge - video.currentTime) * 1000));
  }
  const quality = video?.getVideoPlaybackQuality?.();
  const now = performance.now();
  /** @param {number | null} since */
  const elapsed = since => (since === null ? 0 : Math.round(Math.max(0, now - since)));
  const { path, queueMs, firstFrameMs, freezeCount, freezeMs, watchMs, reason, attempts } = attempt;
  return {
    path,
    queueMs,
    firstFrameMs,
    freezeCount,
    freezeMs: freezeMs + elapsed(attempt.stalledSince),
    reason,
    attempts,
    watchMs: watchMs + elapsed(attempt.playingSince),
    stalledMedia: attempt.stalledMedia,
    ...player?.metrics,
    bufferedWindowMs,
    bufferLagMs,
    decodedDimensions:
      video?.videoWidth && video.videoHeight ? { width: video.videoWidth, height: video.videoHeight } : null,
    droppedFrames: quality?.droppedVideoFrames ?? null,
  };
}

/** @param {Attempt | null | undefined} attempt @param {number} [now] */
export function finishWatching(attempt, now) {
  if (!attempt || attempt.playingSince === null) return;
  attempt.watchMs += Math.round(Math.max(0, (now ?? performance.now()) - attempt.playingSince));
  attempt.playingSince = null;
}

/** @param {Attempt | null | undefined} attempt @param {number} [now] */
export function finishFreeze(attempt, now) {
  if (!attempt || attempt.stalledSince === null) return;
  attempt.freezeMs += Math.round((now ?? performance.now()) - attempt.stalledSince);
  attempt.stalledSince = null;
}

/**
 * @param {Totals} totals
 * @param {Pick<Attempt, 'watchMs' | 'freezeMs' | 'freezeCount' | 'reason' | 'peakPendingBytes'> | null | undefined} attempt
 */
export function addPlaybackTotals(totals, attempt) {
  if (!attempt) return;
  totals.watchMs += attempt.watchMs;
  totals.freezeMs += attempt.freezeMs;
  totals.freezeCount += attempt.freezeCount;
  totals.peakPendingBytes = Math.max(totals.peakPendingBytes, attempt.peakPendingBytes ?? 0);
  if (attempt.reason) totals.failures[attempt.reason] = (totals.failures[attempt.reason] ?? 0) + 1;
}

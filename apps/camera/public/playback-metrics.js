// Accounting for one playback attempt: watch time, freezes and failure totals.
export function playbackMetrics(camera) {
  const { attempt, player } = camera;
  if (!attempt) return null;
  const video = player?.video;
  const ranges = video?.buffered;
  const edge = ranges?.length ? ranges.end(ranges.length - 1) : null;
  const quality = video?.getVideoPlaybackQuality?.();
  const now = performance.now();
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
    bufferedWindowMs: edge === null ? null : Math.round((edge - ranges.start(0)) * 1000),
    bufferLagMs: edge === null ? null : Math.max(0, Math.round((edge - video.currentTime) * 1000)),
    decodedDimensions:
      video?.videoWidth && video.videoHeight ? { width: video.videoWidth, height: video.videoHeight } : null,
    droppedFrames: quality?.droppedVideoFrames ?? null,
  };
}

export function finishWatching(attempt, now) {
  if (!attempt || attempt.playingSince === null) return;
  attempt.watchMs += Math.round(Math.max(0, (now ?? performance.now()) - attempt.playingSince));
  attempt.playingSince = null;
}

export function finishFreeze(attempt, now) {
  if (!attempt || attempt.stalledSince === null) return;
  attempt.freezeMs += Math.round((now ?? performance.now()) - attempt.stalledSince);
  attempt.stalledSince = null;
}

export function addPlaybackTotals(totals, attempt) {
  if (!attempt) return;
  totals.watchMs += attempt.watchMs;
  totals.freezeMs += attempt.freezeMs;
  totals.freezeCount += attempt.freezeCount;
  totals.peakPendingBytes = Math.max(totals.peakPendingBytes, attempt.peakPendingBytes ?? 0);
  if (attempt.reason) totals.failures[attempt.reason] = (totals.failures[attempt.reason] ?? 0) + 1;
}

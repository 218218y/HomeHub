// All quantities are media seconds, except the reserve (wall-clock seconds).
// For compressed 4×/16× output the actual browser rate is often 1, not the
// requested source rate. A future buffered range never fills the current one.
/**
 * @param {TimeRanges} ranges
 * @param {number} at
 * @param {number} end
 * @param {number} rate
 */
export function scanBufferDecision(ranges, at, end, rate, refilling = false, allowKnownGap = false) {
  let ahead = 0;
  let boundedByGap = false;
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= at + 0.015 && ranges.end(i) > at) {
      ahead = ranges.end(i) - at;
      boundedByGap = allowKnownGap && i + 1 < ranges.length && ranges.start(i + 1) - ranges.end(i) > 0.075;
      break;
    }
  }
  // A short startup reserve and a larger restart reserve avoid the old
  // full-window gate and immediate play/wait oscillation. The remaining
  // window is a ceiling, not a prerequisite for starting the scan.
  // An observed split in absolute-clock media can bound a short playable range. The
  // player still stops at its edge and requires an explicit gap action.
  const reserve = Math.min(Math.max(0, end - at), rate * (refilling ? 1 : 0.5), boundedByGap ? ahead : Infinity);
  return { ahead, reserve, ready: ahead > 0 && ahead + 0.015 >= reserve };
}

// A camera rarely sustains its nominal scan rate. Showing the picture a little
// slower while the buffer is short replaces a stop with a steady picture.
/** @param {number} ahead Buffered seconds of compressed media. */
export function scanPace(ahead) {
  if (ahead >= 1.5) return 1;
  if (ahead >= 1) return 0.85;
  return ahead >= 0.5 ? 0.7 : 0.5;
}

// The longest run of files one read may cover, in recorded seconds. Keep it
// aligned with archiveWindowSeconds on the server and playbackWindow in the reader.
/** @param {number} speed */
export const archiveWindowSeconds = speed => (speed === 16 ? 3600 : speed === 4 ? 900 : 300);

/** @param {{readSpeed: number, requestedSpeed: number, mediaSpeed: number, clientRate?: boolean, streamFinished?: boolean}} state */
export function needsArchiveRead({ readSpeed, requestedSpeed, mediaSpeed, clientRate, streamFinished }) {
  // Never infer the camera's read mode from an uncompressed response alone.
  // Only an explicit server capability permits an in-place rate change.
  if (clientRate && mediaSpeed === 1) return false;
  return readSpeed < mediaSpeed || (readSpeed !== requestedSpeed && !streamFinished);
}

// The catalogue lookup uses integer seconds; media requests use milliseconds.
// Use one normalized offset for the request, the pending seek and the receipt.
/** @param {number} offset @param {number} duration */
export function archiveSeekOffset(offset, duration) {
  return Math.round(Math.min(Math.max(0, offset), Math.max(0, duration - 0.15)) * 1000) / 1000;
}

// Progressive continuation can start before the full successor is verified.
// Adapt only its scheduling lead, never the boundary or receipt validation.
// Keep the existing minimum, and cap early reads to limit resource usage.
/** @param {number} firstMediaMs */
export function archivePrefetchLead(firstMediaMs) {
  if (!Number.isFinite(firstMediaMs) || firstMediaMs < 0) return 20;
  return Math.min(60, Math.max(20, (firstMediaMs / 1000) * 2 + 5));
}

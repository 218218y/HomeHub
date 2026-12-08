// All quantities are media seconds, except the reserve (wall-clock seconds).
// For compressed 4×/16× output the actual browser rate is often 1, not the
// requested source rate. A future buffered range never fills the current one.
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

export function needsArchiveRead({ readSpeed, requestedSpeed, mediaSpeed, clientRate, streamFinished }) {
  // Never infer the camera's read mode from an uncompressed response alone.
  // Only an explicit server capability permits an in-place rate change.
  if (clientRate && mediaSpeed === 1) return false;
  return readSpeed < mediaSpeed || (readSpeed !== requestedSpeed && !streamFinished);
}

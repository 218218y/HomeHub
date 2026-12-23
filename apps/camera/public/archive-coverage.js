const sourceToleranceMs = 150;
const maxSourceGapMs = 300;

function trackRange(track) {
  if (
    !track ||
    !['firstTick', 'endTick', 'largestGap', 'timescale'].every(
      key => Number.isSafeInteger(track[key]) && track[key] >= 0,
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

// X closes a read command. The source timestamps and, when supplied, the
// muxed track ranges determine whether that command actually covered its end.
export function archiveBoundary(batch, windowEnd, requestedOffset, completion) {
  if (completion.terminal !== 'complete') return;
  const candidate = completion.next ?? windowEnd;
  if (!Number.isSafeInteger(candidate) || candidate <= batch.start || candidate > windowEnd)
    return { unverified: true };
  const unknown = { unverified: true, nextCandidate: candidate };
  const { report } = completion;
  if (
    !report ||
    report.start !== batch.start ||
    report.speed !== 1 ||
    report.reason !== (completion.next === undefined ? 'finished' : 'continuation') ||
    !['firstMs', 'lastMs', 'maxGapMs'].every(key => Number.isSafeInteger(report[key]) && report[key] >= 0) ||
    report.lastMs < report.firstMs ||
    report.maxGapMs > maxSourceGapMs
  )
    return unknown;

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

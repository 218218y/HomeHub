const maxMeasurementWindows = 64;

export function browserContinuity(report, cleanedUp) {
  const checks = {
    minimumDuration: report.sampleSeconds >= 660,
    displayedBoundaries: report.displayedBoundaries >= 10 && report.sources === 1,
    frameGap: report.displayedBoundaries >= 10 && report.displayFreezeMs.p95 <= 250 && report.displayFreezeMs.max <= 750,
    noTerminalStall: Number.isFinite(report.activeTerminalFrameGapMs) && report.activeTerminalFrameGapMs <= 750 &&
      ['budget', 'verified-boundary'].includes(report.terminalState),
    effectiveRate: report.rateBetweenPresentedFrames >= 0.97 && report.rateBetweenPresentedFrames <= 1.03,
    noUnverifiedJumps: report.unverifiedJumpSeconds === 0,
    cleanup: cleanedUp === true,
  };
  const reasons = Object.keys(checks).filter(check => !checks[check]);
  const windows = report.windowEvidence ?? [];
  const blocked = [];
  if (!windows.length || windows.length > maxMeasurementWindows || report.windowEvidenceTruncated) {
    blocked.push('window-evidence-incomplete');
  }
  for (const { window, timing, input, terminal } of windows) {
    const context = 'window-' + window + '-';
    if (terminal === 'error' || terminal === 'producer-error' || terminal === 'interrupted') reasons.push(context + 'producer-terminal');
    if (!timing || !input || terminal !== 'complete') {
      blocked.push(context + 'producer-coverage-unverified');
      continue;
    }
    if (!timing.sourceClock?.absolute || timing.sourceClock.lateVideo || timing.compressedMs || timing.segmentShiftMs) {
      reasons.push(context + 'source-clock');
    }
    if (input.audioPackets > 0 && (!timing.audioSamples || input.audioNoTrack > 0 || input.audioInvalid > 0 ||
        input.audioRelativeClock > 0 || timing.sourceClock?.audioDrops > 0 || timing.audioGapMs > 80)) {
      reasons.push(context + 'source-audio-degraded');
    } else if (!input.audioPackets || !timing.audioSamples || !Number.isFinite(timing.audioGapMs)) {
      blocked.push(context + 'source-audio-unverified');
    }
  }
  blocked.push('presented-frame-identity-unverified', 'audible-av-sync-unverified');
  return { result: reasons.length ? 'FAIL' : 'BLOCKED', continuity: checks, reasons: [...reasons, ...blocked] };
}

// A reference and an observation for one synthetic window; all times are
// relative to the common playback origin, measured on the same clock.
export function qualifySyntheticWindow(reference, evidence) {
  const { scope, frameIds, pulseMs } = reference;
  if (!evidence || scope?.kind !== 'synthetic' || !scope.run || !Number.isSafeInteger(scope.generation) ||
      !Number.isSafeInteger(scope.window) || !/^[a-f0-9]{64}$/.test(scope.sha256) ||
      ['kind', 'run', 'generation', 'window', 'sha256'].some(k => scope[k] !== evidence.scope?.[k])) {
    return { result: 'BLOCKED', reasons: ['observation-window-mismatch'] };
  }
  if (!frameIds?.length || !pulseMs?.length || evidence.capture !== 'edge-composited-canvas+web-audio' ||
      !Array.isArray(evidence.frames) || !Array.isArray(evidence.pulses) || evidence.interrupted) {
    return { result: 'BLOCKED', reasons: ['incomplete-observation'] };
  }
  const reasons = [];
  // Time progresses only when a new recognized pixel identity is observed.
  const goodFrames = evidence.frames.length === frameIds.length && evidence.frames.every((frame, i, frames) =>
    frame.id === frameIds[i] && Number.isFinite(frame.wallMs) &&
    (i === 0 || frame.wallMs > frames[i - 1].wallMs && frame.wallMs - frames[i - 1].wallMs <= 80));
  if (!goodFrames) reasons.push('frame-identity-or-cadence');
  if (evidence.terminal !== 'ended' || !Number.isFinite(evidence.terminalMs) ||
      !goodFrames || evidence.terminalMs < evidence.frames.at(-1).wallMs ||
      evidence.terminalMs - evidence.frames.at(-1).wallMs > 120) {
    reasons.push('unverified-rendered-tail');
  }
  if (evidence.pulses.length !== pulseMs.length ||
      evidence.pulses.some((pulse, i) => !Number.isFinite(pulse) || Math.abs(pulse - pulseMs[i]) > 60)) {
    reasons.push('audio-pulse-presence-or-alignment');
  }
  return { result: reasons.length ? 'FAIL' : 'PASS', reasons };
}

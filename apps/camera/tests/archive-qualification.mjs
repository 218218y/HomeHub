import { sourceAssessment } from '../../../windows/archive-player/recording-source.mjs';

export const maxMeasurementWindows = 512;
const nonnegative = value => Number.isFinite(value) && value >= 0;

export function measureSourceReceipt({ receipt, start, end, offset, outcome }) {
  if (
    ![start, end, offset].every(Number.isSafeInteger) ||
    start <= 0 ||
    end <= start ||
    end - start > 900 ||
    offset < 0 ||
    offset >= (end - start) * 1000 ||
    (outcome?.next != null && outcome.next !== end)
  )
    return null;
  const terminal = ['complete', 'producer-error'].includes(outcome?.terminal) ? outcome.terminal : null;
  return sourceAssessment({ terminal, receipt, next: outcome?.next ?? null }, { start, end, offset });
}

export function browserContinuity(report, cleanedUp) {
  const checks = {
    minimumDuration: report.sampleSeconds >= 660,
    displayedBoundaries: report.displayedBoundaries >= 10 && report.sources === 1,
    frameGap:
      report.displayedBoundaries >= 10 &&
      nonnegative(report.displayFreezeMs?.p95) &&
      nonnegative(report.displayFreezeMs?.max) &&
      report.displayFreezeMs.p95 <= 250 &&
      report.displayFreezeMs.p95 <= report.displayFreezeMs.max &&
      report.displayFreezeMs.max <= 750,
    noTerminalStall:
      nonnegative(report.activeTerminalFrameGapMs) &&
      report.activeTerminalFrameGapMs <= 750 &&
      ['budget', 'verified-boundary'].includes(report.terminalState),
    effectiveRate: report.rateBetweenPresentedFrames >= 0.97 && report.rateBetweenPresentedFrames <= 1.03,
    noUnverifiedJumps: report.unverifiedJumpSeconds === 0 && !report.presentationSeek,
    cleanup: cleanedUp === true,
  };
  const reasons = Object.keys(checks).filter(check => !checks[check]);
  const windows = report.windowEvidence ?? [];
  const blocked = [];
  if (!windows.length || windows.length > maxMeasurementWindows || report.windowEvidenceTruncated) {
    blocked.push('window-evidence-incomplete');
  }
  for (const [index, { window, timing, input, terminal, assessment }] of windows.entries()) {
    if (window !== index + 1) reasons.push('window-order-invalid');
    const context = 'window-' + window + '-';
    if (terminal === 'error' || terminal === 'producer-error' || terminal === 'interrupted')
      reasons.push(context + 'producer-terminal');
    if (!timing || !input || terminal !== 'complete') {
      blocked.push(context + 'producer-coverage-unverified');
      continue;
    }
    if (!timing.sourceClock?.absolute || timing.sourceClock.lateVideo || timing.compressedMs || timing.segmentShiftMs) {
      reasons.push(context + 'source-clock');
    }
    if (
      timing.sourceClock?.videoGaps > 0 ||
      timing.videoGapMs > 300 ||
      assessment?.internalSourceGapMs > 300 ||
      assessment?.internalPresentationGapMs > 300 ||
      (assessment && assessment.status !== 'source-complete')
    ) {
      reasons.push(context + 'source-video-gap');
    }
    if (
      input.audioPackets > 0 &&
      (!timing.audioSamples ||
        input.audioNoTrack > 0 ||
        input.audioInvalid > 0 ||
        input.audioRelativeClock > 0 ||
        timing.sourceClock?.audioDrops > 0 ||
        timing.audioGapMs > 80)
    ) {
      reasons.push(context + 'source-audio-degraded');
    } else if (['missing', 'degraded'].includes(assessment?.audio?.status)) {
      reasons.push(context + 'source-audio-degraded');
    } else if (assessment?.audio?.status !== 'mux-timing-verified') {
      blocked.push(context + 'source-audio-unverified');
    }
  }
  blocked.push('presented-frame-identity-unverified', 'audible-av-sync-unverified');
  return { result: reasons.length ? 'FAIL' : 'BLOCKED', continuity: checks, reasons: [...reasons, ...blocked] };
}

// A reference and an observation for one synthetic window; all times are
// relative to the common playback origin, measured on the same clock.
export function qualifySyntheticWindow(reference, evidence) {
  const { scope, frameIds, frameMs, pulseMs, durationMs } = reference;
  if (
    !evidence ||
    scope?.kind !== 'synthetic' ||
    !scope.run ||
    !Number.isSafeInteger(scope.generation) ||
    !Number.isSafeInteger(scope.window) ||
    !/^[a-f0-9]{64}$/.test(scope.sha256) ||
    ['kind', 'run', 'generation', 'window', 'sha256'].some(k => scope[k] !== evidence.scope?.[k])
  ) {
    return { result: 'BLOCKED', reasons: ['observation-window-mismatch'] };
  }
  const increasing = values =>
    Array.isArray(values) &&
    values.length > 0 &&
    values.every((time, i) => nonnegative(time) && (i === 0 || time > values[i - 1]));
  if (
    !Array.isArray(frameIds) ||
    !frameIds.every(Number.isSafeInteger) ||
    new Set(frameIds).size !== frameIds.length ||
    !increasing(frameMs) ||
    frameIds.length !== frameMs.length ||
    !increasing(pulseMs) ||
    !nonnegative(durationMs) ||
    durationMs <= Math.max(frameMs.at(-1), pulseMs.at(-1)) ||
    evidence.capture !== 'edge-composited-canvas+web-audio' ||
    evidence.clock !== 'shared-relative-ms' ||
    !nonnegative(evidence.clockUncertaintyMs) ||
    evidence.clockUncertaintyMs > 20 ||
    !Array.isArray(evidence.frames) ||
    !Array.isArray(evidence.pulses) ||
    evidence.interrupted
  ) {
    return { result: 'BLOCKED', reasons: ['incomplete-observation'] };
  }
  const reasons = [];
  // Time progresses only when a new recognized pixel identity is observed.
  const goodFrames =
    evidence.frames.length === frameIds.length &&
    evidence.frames.every(
      (frame, i, frames) =>
        frame?.id === frameIds[i] &&
        nonnegative(frame.wallMs) &&
        Math.abs(frame.wallMs - frameMs[i]) + evidence.clockUncertaintyMs <= 40 &&
        (i === 0 ||
          (frame.wallMs > frames[i - 1].wallMs &&
            Math.abs(frame.wallMs - frames[i - 1].wallMs - (frameMs[i] - frameMs[i - 1])) <= 40)),
    );
  if (!goodFrames) reasons.push('frame-identity-or-cadence');
  if (
    evidence.terminal !== 'ended' ||
    !nonnegative(evidence.terminalMs) ||
    !goodFrames ||
    evidence.terminalMs < evidence.frames.at(-1).wallMs ||
    Math.abs(evidence.terminalMs - durationMs) > 120
  ) {
    reasons.push('unverified-rendered-tail');
  }
  if (
    evidence.pulses.length !== pulseMs.length ||
    evidence.pulses.some(
      (pulse, i) =>
        !nonnegative(pulse) ||
        Math.abs(pulse - pulseMs[i]) + evidence.clockUncertaintyMs > 60 ||
        (i > 0 && pulse <= evidence.pulses[i - 1]),
    )
  ) {
    reasons.push('audio-pulse-presence-or-alignment');
  }
  return { result: reasons.length ? 'FAIL' : 'PASS', reasons };
}

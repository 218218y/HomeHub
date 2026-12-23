import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserContinuity, measureSourceReceipt, qualifySyntheticWindow } from './archive-qualification.mjs';

const report = {
  sampleSeconds: 660,
  displayedBoundaries: 11,
  sources: 1,
  displayFreezeMs: { p95: 230, max: 430 },
  activeTerminalFrameGapMs: 40,
  terminalState: 'budget',
  rateBetweenPresentedFrames: 1.001,
  unverifiedJumpSeconds: 0,
  windowEvidence: [1, 2].map(window => ({
    window,
    terminal: 'complete',
    timing: { sourceClock: { absolute: true }, audioSamples: 6000, audioGapMs: 0 },
    input: { audioPackets: 6000, audioNoTrack: 0, audioInvalid: 0, audioRelativeClock: 0 },
  })),
};

test('browser evidence keeps a missing track in one source window visible', () => {
  assert.equal(browserContinuity(report, true).result, 'BLOCKED');
  const badWindow = { ...report.windowEvidence[1], timing: { ...report.windowEvidence[1].timing, audioSamples: 0 } };
  const result = browserContinuity({ ...report, windowEvidence: [report.windowEvidence[0], badWindow] }, true);
  assert.equal(result.result, 'FAIL');
  assert.ok(result.reasons.includes('window-2-source-audio-degraded'));
});

test('a clock jump or an intentional pause cannot qualify an uninterrupted wall-time run', () => {
  const result = browserContinuity(
    { ...report, rateBetweenPresentedFrames: 1.07, unverifiedJumpSeconds: 4, terminalState: 'paused' },
    true,
  );
  assert.equal(result.result, 'FAIL');
  assert.deepEqual(result.reasons.slice(0, 3), ['noTerminalStall', 'effectiveRate', 'noUnverifiedJumps']);
});

test('unmeasured freeze and known source holes fail online continuity', () => {
  const window = report.windowEvidence[0];
  const result = browserContinuity(
    {
      ...report,
      displayFreezeMs: { p95: null, max: null },
      windowEvidence: [
        { ...window, timing: { ...window.timing, videoGapMs: 2000, sourceClock: { absolute: true, videoGaps: 20 } } },
      ],
    },
    true,
  );
  assert.equal(result.continuity.frameGap, false);
  assert.equal(result.result, 'FAIL');
  assert.ok(result.reasons.includes('window-1-source-video-gap'));
});

test('browser diagnostics use the companion receipt contract without exporting the archive timestamp', () => {
  const start = 1700000000;
  const receipt = {
    start,
    firstMs: 10,
    lastMs: 59970,
    videoMs: 59800,
    speed: 1,
    reason: 'finished',
    audioSeen: true,
    audioMs: 40,
  };
  const args = { start, end: start + 60, offset: 0, outcome: { terminal: 'complete' }, receipt };
  const result = measureSourceReceipt(args);
  assert.equal(result.status, 'source-complete');
  assert.equal(result.audio.status, 'missing');
  assert.doesNotMatch(JSON.stringify(result), /1700000000/);
  assert.equal(measureSourceReceipt({ ...args, outcome: { terminal: 'complete', next: args.end + 1 } }), null);
});

test('only independent, scoped synthetic video and sound evidence qualifies', () => {
  const scope = { kind: 'synthetic', run: 'fixture-1', generation: 7, window: 2, sha256: '2'.repeat(64) };
  const reference = {
    scope,
    frameIds: Array.from({ length: 50 }, (_, i) => i + 1),
    frameMs: Array.from({ length: 50 }, (_, i) => i * 40),
    pulseMs: [200, 900, 1600],
    durationMs: 2000,
  };
  const evidence = {
    scope,
    capture: 'edge-composited-canvas+web-audio',
    clock: 'shared-relative-ms',
    clockUncertaintyMs: 5,
    terminal: 'ended',
    terminalMs: 2033,
    frames: reference.frameIds.map((id, i) => ({ id, wallMs: i * 40 })),
    pulses: [211, 908, 1613],
  };
  assert.deepEqual(qualifySyntheticWindow(reference, evidence), { result: 'PASS', reasons: [] });
  assert.deepEqual(qualifySyntheticWindow(reference, { ...evidence, scope: { ...scope, generation: 6 } }), {
    result: 'BLOCKED',
    reasons: ['observation-window-mismatch'],
  });
  assert.deepEqual(qualifySyntheticWindow(reference, { ...evidence, interrupted: true }), {
    result: 'BLOCKED',
    reasons: ['incomplete-observation'],
  });
  assert.equal(qualifySyntheticWindow(reference, { ...evidence, clockUncertaintyMs: 21 }).result, 'BLOCKED');
  assert.equal(
    qualifySyntheticWindow(reference, {
      ...evidence,
      terminalMs: 12033,
      frames: evidence.frames.map(frame => ({ ...frame, wallMs: frame.wallMs + 10000 })),
    }).result,
    'FAIL',
  );
  assert.equal(qualifySyntheticWindow(reference, { ...evidence, pulses: [-1, 908, 1613] }).result, 'FAIL');
  const repeated = [...evidence.frames];
  repeated[49] = { ...repeated[49], id: 49 };
  assert.deepEqual(qualifySyntheticWindow(reference, { ...evidence, frames: repeated, pulses: [] }), {
    result: 'FAIL',
    reasons: ['frame-identity-or-cadence', 'unverified-rendered-tail', 'audio-pulse-presence-or-alignment'],
  });
});

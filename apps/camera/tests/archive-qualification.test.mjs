import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserContinuity, qualifySyntheticWindow } from './archive-qualification.mjs';

const report = {
  sampleSeconds: 660, displayedBoundaries: 11, sources: 1,
  displayFreezeMs: { p95: 230, max: 430 }, activeTerminalFrameGapMs: 40, terminalState: 'budget',
  rateBetweenPresentedFrames: 1.001, unverifiedJumpSeconds: 0,
  windowEvidence: [1, 2].map(window => ({ window, terminal: 'complete',
    timing: { sourceClock: { absolute: true }, audioSamples: 6000, audioGapMs: 0 },
    input: { audioPackets: 6000, audioNoTrack: 0, audioInvalid: 0, audioRelativeClock: 0 } })),
};

test('browser evidence keeps a missing track in one source window visible', () => {
  assert.equal(browserContinuity(report, true).result, 'BLOCKED');
  const badWindow = { ...report.windowEvidence[1], timing: { ...report.windowEvidence[1].timing, audioSamples: 0 } };
  const result = browserContinuity({ ...report, windowEvidence: [report.windowEvidence[0], badWindow] }, true);
  assert.equal(result.result, 'FAIL');
  assert.ok(result.reasons.includes('window-2-source-audio-degraded'));
});

test('a clock jump or an intentional pause cannot qualify an uninterrupted wall-time run', () => {
  const result = browserContinuity({ ...report, rateBetweenPresentedFrames: 1.07,
    unverifiedJumpSeconds: 4, terminalState: 'paused' }, true);
  assert.equal(result.result, 'FAIL');
  assert.deepEqual(result.reasons.slice(0, 3), ['noTerminalStall', 'effectiveRate', 'noUnverifiedJumps']);
});

test('only independent, scoped synthetic video and sound evidence qualifies', () => {
  const scope = { kind: 'synthetic', run: 'fixture-1', generation: 7, window: 2, sha256: '2'.repeat(64) };
  const reference = { scope, frameIds: Array.from({ length: 50 }, (_, i) => i + 1), pulseMs: [200, 900, 1600] };
  const evidence = { scope, capture: 'edge-composited-canvas+web-audio', terminal: 'ended', terminalMs: 2033,
    frames: reference.frameIds.map((id, i) => ({ id, wallMs: i * 40 })), pulses: [211, 908, 1613] };
  assert.deepEqual(qualifySyntheticWindow(reference, evidence), { result: 'PASS', reasons: [] });
  assert.deepEqual(qualifySyntheticWindow(reference, { ...evidence, scope: { ...scope, generation: 6 } }),
    { result: 'BLOCKED', reasons: ['observation-window-mismatch'] });
  assert.deepEqual(qualifySyntheticWindow(reference, { ...evidence, interrupted: true }),
    { result: 'BLOCKED', reasons: ['incomplete-observation'] });
  const repeated = [...evidence.frames];
  repeated[49] = { ...repeated[49], id: 49 };
  assert.deepEqual(qualifySyntheticWindow(reference, { ...evidence, frames: repeated, pulses: [] }),
    { result: 'FAIL', reasons: ['frame-identity-or-cadence', 'unverified-rendered-tail', 'audio-pulse-presence-or-alignment'] });
});

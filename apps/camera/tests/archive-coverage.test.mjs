import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveBoundary } from '../public/archive-coverage.js';

const batch = { start: 1796040000, duration: 2 };
const planned = batch.start + batch.duration;
const report = { start: batch.start, speed: 1, firstMs: 0, lastMs: 1960, maxGapMs: 40, reason: 'finished' };
const boundary = (overrides = {}, completion = {}) =>
  archiveBoundary(batch, planned, 0, {
    terminal: 'complete',
    report: { ...report, ...overrides },
    ...completion,
  });

test('legacy source timestamps cover the boundary independently of the terminal packet', () => {
  assert.deepEqual(boundary(), { verifiedEnd: planned });
  assert.deepEqual(boundary({}, { report: undefined }), { unverified: true, nextCandidate: planned });
  assert.deepEqual(boundary({ start: batch.start + 1 }), { unverified: true, nextCandidate: planned });
  assert.deepEqual(boundary({}, { terminal: 'producer-error' }), undefined);
  assert.deepEqual(boundary({}, { next: planned + 20 }), { unverified: true });
});

test('a scan covers its window up to the camera sampling, and never as a full recording', () => {
  const run = { start: batch.start, duration: 3600 };
  const end = run.start + run.duration;
  const scan = (speed, overrides, completion = {}) =>
    archiveBoundary(
      run,
      end,
      0,
      { terminal: 'complete', report: { ...report, speed, maxGapMs: 0, lastMs: 3588000, ...overrides }, ...completion },
      speed,
    );
  for (const speed of [4, 16]) {
    assert.deepEqual(scan(speed), { verifiedEnd: end });
    assert.deepEqual(scan(speed, { lastMs: 3586000 }), { unverified: true, nextCandidate: end });
    assert.deepEqual(scan(speed, { speed: 1 }), { unverified: true, nextCandidate: end });
    assert.deepEqual(scan(speed, { reason: 'continuation' }), { unverified: true, nextCandidate: end });
    // The camera stopped after an earlier file: viewing goes on from there.
    assert.deepEqual(scan(speed, { reason: 'continuation', lastMs: 55000 }, { next: run.start + 60 }), {
      verifiedEnd: run.start + 60,
    });
    assert.deepEqual(scan(speed, { reason: 'continuation', lastMs: 61400 }, { next: run.start + 60 }), {
      verifiedEnd: run.start + 61,
    });
  }
  assert.deepEqual(boundary({ speed: 16 }), { unverified: true, nextCandidate: planned });
});

test('short tails preserve an explicit destination and other coverage gaps require a decision', () => {
  assert.deepEqual(boundary({ lastMs: 1600 }), { gapStart: batch.start + 1.6, nextCandidate: planned });
  for (const unverified of [
    { firstMs: 400 },
    { maxGapMs: 600 },
    { speed: 4 },
    { speed: 16 },
    { timing: { version: 1, compressedMs: 160 } },
    { timing: { version: 1, source: { videoGaps: 1 } } },
  ]) {
    assert.deepEqual(boundary(unverified), { unverified: true, nextCandidate: planned });
  }
});

test('a late landing with a verified tail remains an explicit continuation', () => {
  const timing = { version: 1, video: { timescale: 90000, firstTick: 0, endTick: 48600, largestGap: 0 } };
  const result = boundary({ firstMs: 1460, timing });
  assert.deepEqual(result, { unverified: true, nextCandidate: planned, verifiedTail: planned, lateLandingMs: 1460 });
  assert.deepEqual(
    boundary({
      firstMs: 1460,
      lastMs: 1710,
      timing: {
        ...timing,
        video: { ...timing.video, endTick: 24300 },
      },
    }),
    { unverified: true, nextCandidate: planned },
  );
});

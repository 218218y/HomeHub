import assert from 'node:assert/strict';
import test from 'node:test';
import {
  needsArchiveRead,
  scanBufferDecision,
  archiveSeekOffset,
  archivePrefetchLead,
  archiveWindowSeconds,
  scanPace,
} from '../public/archive-scan-buffer.js';
import { archiveReadPolicy, archiveWindowSeconds as serverWindow } from '../archive-request.mts';

const ranges = (...entries) => ({ length: entries.length, start: i => entries[i][0], end: i => entries[i][1] });

test('fast startup requires only a short playable reserve, not a complete 60–300s window', () => {
  for (const speed of [4, 16]) {
    const reserve = speed / 2;
    for (const end of [60, 300]) {
      assert.deepEqual(scanBufferDecision(ranges([0, reserve]), 0, end, speed), {
        ahead: reserve,
        reserve,
        ready: true,
      });
      assert.equal(scanBufferDecision(ranges([0, reserve - 0.1]), 0, end, speed).ready, false);
      assert.equal(scanBufferDecision(ranges([0, 15 + reserve]), 15, end, speed).ready, true);
    }
  }
});

test('a short scan buffer slows the picture in steps before it is empty', () => {
  assert.deepEqual([3, 1.5, 1.2, 0.8, 0.2, 0].map(scanPace), [1, 1, 0.85, 0.7, 0.5, 0.5]);
});

test('the page and the server agree on the longest window of every speed', () => {
  for (const speed of [1, 4, 16]) assert.equal(archiveWindowSeconds(speed), serverWindow(speed));
  // A join is never more frequent on the screen than it is at 1×, apart from the hour limit.
  assert.deepEqual(
    [1, 4, 16].map(speed => archiveWindowSeconds(speed) / speed),
    [300, 225, 225],
  );
});

test('refill hysteresis uses actual browser rate, including camera-compressed media', () => {
  for (const rate of [1, 4, 16]) {
    assert.equal(scanBufferDecision(ranges([0, rate * 0.5]), 0, 60, rate, true).ready, false);
    assert.equal(scanBufferDecision(ranges([0, rate]), 0, 60, rate, true).ready, true);
  }
  assert.equal(scanBufferDecision(ranges([0, 0.5]), 0, 60 / 16, 1).ready, true);
  assert.equal(scanBufferDecision(ranges([0, 60]), 59.9, 60, 16, true).ready, true);
});

test('a disconnected future range cannot satisfy the current scan buffer', () => {
  assert.equal(scanBufferDecision(ranges([0, 1], [3, 60]), 0.5, 60, 16).ready, false);
  assert.equal(scanBufferDecision(ranges([3, 60]), 0.5, 60, 4).ready, false);
  assert.equal(scanBufferDecision(ranges([0, 60]), 0.5, 60, 16).ready, true);
  assert.equal(scanBufferDecision(ranges(), 0, 60, 16).ready, false);
  // On the absolute-clock path the player may consume the current short
  // range before offering explicit gap recovery, never the future range.
  assert.deepEqual(scanBufferDecision(ranges([0, 1], [3, 60]), 0.5, 60, 16, false, true), {
    ahead: 0.5,
    reserve: 0.5,
    ready: true,
  });
  assert.equal(scanBufferDecision(ranges([0, 1], [3, 60]), 1.1, 60, 16, false, true).ready, false);
});

test('only the HLC7 ordinary path shares one full-rate read across requested speeds', () => {
  for (const rate of [1, 4, 16]) {
    assert.deepEqual(archiveReadPolicy('isa.camera.hlc7', rate), { clientRate: true, readSpeed: 1 });
    for (const model of ['mxiang.camera.c500os', 'unknown']) {
      assert.deepEqual(archiveReadPolicy(model, rate), { clientRate: false, readSpeed: rate });
    }
  }
  assert.deepEqual(archiveReadPolicy('isa.camera.hlc7', 4, true), { clientRate: false, readSpeed: 4 });
});

test('an explicit full-rate response allows changing rates without reopening; native scans stay fenced', () => {
  for (const requestedSpeed of [1, 4, 16])
    for (const readSpeed of [1, 4, 16]) {
      assert.equal(
        needsArchiveRead({ requestedSpeed, readSpeed, mediaSpeed: 1, clientRate: true, streamFinished: false }),
        false,
      );
      assert.equal(
        needsArchiveRead({ requestedSpeed, readSpeed, mediaSpeed: 1, clientRate: false, streamFinished: false }),
        requestedSpeed !== readSpeed,
      );
    }
  assert.equal(
    needsArchiveRead({ requestedSpeed: 4, readSpeed: 16, mediaSpeed: 4, clientRate: false, streamFinished: false }),
    true,
  );
  assert.equal(
    needsArchiveRead({ requestedSpeed: 16, readSpeed: 1, mediaSpeed: 16, clientRate: true, streamFinished: true }),
    true,
  );
  assert.equal(
    needsArchiveRead({ requestedSpeed: 1, readSpeed: 16, mediaSpeed: 1, clientRate: false, streamFinished: true }),
    false,
  );
});

test('seek offsets use the same bounded millisecond value for request and playback', () => {
  assert.equal(archiveSeekOffset(1.234999895, 60), 1.235);
  assert.equal(archiveSeekOffset(59.99, 60), 59.85);
  assert.equal(archiveSeekOffset(-1, 60), 0);
  assert.equal(archiveSeekOffset(0.1, 0.1), 0);
});

test('progressive lookahead adapts to measured first media latency with bounded lead', () => {
  for (const ms of [undefined, NaN, -1, 0, 1000, 7500]) assert.equal(archivePrefetchLead(ms), 20);
  assert.equal(archivePrefetchLead(12000), 29);
  assert.equal(archivePrefetchLead(27000), 59);
  assert.equal(archivePrefetchLead(120000), 60);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { localSeconds, timelineViewport } from '../public/archive-timeline.js';

test('continuous viewport clamps to day edges and supports second-level zoom', () => {
  assert.deepEqual(timelineViewport(0, 86400, 43200, 3600), { from: 41400, to: 45000 });
  assert.deepEqual(timelineViewport(0, 86400, 0, 1), { from: 0, to: 60 });
  assert.deepEqual(timelineViewport(0, 86400, 86400, 3600), { from: 82800, to: 86400 });
});

test('full-day viewport uses actual Israel clock day length across DST', () => {
  for (const [day, next, hours] of [['2026-03-27','2026-03-28',23], ['2026-10-25','2026-10-26',25]]) {
    const start = localSeconds(day, '00:00');
    const end = localSeconds(next, '00:00');
    assert.equal(end - start, hours * 3600);
    assert.deepEqual(timelineViewport(start, end, start, 100000), { from: start, to: end });
  }
});

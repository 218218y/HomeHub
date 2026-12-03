import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveHours, localInstants, localSeconds, timelineViewport } from '../public/archive-timeline.js';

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

test('an hour that starts during an existing clip keeps the original clip and covered seek point', () => {
  const day = '2026-11-26';
  const at = localSeconds(day, '15:00');
  const clip = { start: at - 120, duration: 300, event: true };
  const hours = archiveHours(day, [clip]);
  assert.deepEqual(hours[14].clips, [{ clip, at: clip.start }]);
  assert.deepEqual(hours[15].clips, [{ clip, at }]);
  assert.deepEqual(hours[16].clips, []);
  const midnight = localSeconds(day, '00:00');
  const crossing = { start: midnight - 10, duration: 30 };
  assert.deepEqual(archiveHours(day, [crossing])[0].clips, [{ clip: crossing, at: midnight }]);
});

test('the 23-hour day omits the skipped hour and the 25-hour day keeps repeated hours distinct', () => {
  assert.equal(archiveHours('2026-03-27', []).some(hour => hour.label === '02:00'), false);
  const day = '2026-10-25';
  const starts = localInstants(day, '01:30');
  const clip = { start: starts[1], duration: 60, event: true };
  const repeated = archiveHours(day, [clip]).filter(hour => hour.label.startsWith('01:00'));
  assert.deepEqual(repeated.map(hour => hour.label), ['01:00 (1)', '01:00 (2)']);
  assert.deepEqual(repeated.map(hour => hour.clips), [[], [{ clip, at: starts[1] }]]);
});

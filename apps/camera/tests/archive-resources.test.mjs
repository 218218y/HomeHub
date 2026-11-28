import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveQueue } from '../archive-queue.mjs';
import { catalogDay, recordingCatalog } from '../recording-catalog.mjs';

test('archive work is serialized per camera, and cancelling a queued request releases capacity', async () => {
  const queue = archiveQueue({ perCamera: 2, capacity: 3 });
  const active = Promise.withResolvers();
  const other = Promise.withResolvers();
  const signal = new AbortController().signal;
  const cancelled = new AbortController();
  const first = queue.run('camera', signal, () => active.promise);
  const pending = queue.run('camera', cancelled.signal, () => assert.fail('cancelled job ran'));
  const otherCamera = queue.run('other', signal, () => other.promise);
  assert.equal(queue.size, 3);
  await assert.rejects(queue.run('camera', signal, () => {}), { status: 429 });
  await assert.rejects(queue.run('third', signal, () => {}), { status: 429 });
  const aborted = assert.rejects(pending, { name: 'AbortError' });
  cancelled.abort();
  await aborted;
  assert.equal(queue.size, 2);
  const next = queue.run('camera', signal, () => 'next');
  active.resolve('first');
  assert.deepEqual(await Promise.all([first, next]), ['first', 'next']);
  other.resolve('independent');
  assert.equal(await otherCamera, 'independent');
  assert.equal(queue.size, 0);
});

test('archive shutdown rejects waiting work and lets active cleanup finish', async () => {
  const queue = archiveQueue();
  const gate = Promise.withResolvers();
  const signal = new AbortController().signal;
  const active = queue.run('camera', signal, () => gate.promise);
  const queued = assert.rejects(queue.run('camera', signal, () => assert.fail('shutdown job ran')), { status: 503 });
  queue.close();
  await queued;
  assert.equal(queue.size, 1);
  await assert.rejects(queue.run('other', signal, () => {}), { status: 503 });
  gate.resolve();
  await active;
  assert.equal(queue.size, 0);
});

test('the recording index links across midnight and expires or evicts unused channel indexes', () => {
  const seconds = time => Date.parse(time) / 1000;
  const start = seconds('2026-11-27T23:59:30+02:00');
  const next = seconds('2026-11-28T00:03:00+02:00');
  let now = 0;
  const catalog = recordingCatalog({ capacity: 2, lifetime: 100, now: () => now });
  const index = catalog.replace('first', [null, { start, duration: -5 }, { start, duration: 60, event: true },
    { start, duration: 70 }, { start: next, duration: 60 }]);
  assert.deepEqual(catalogDay(index, null, start + 45), {
    timeZone: 'Asia/Jerusalem', date: '2026-11-28', days: ['2026-11-28', '2026-11-27'], eventDays: ['2026-11-27'],
    clips: [index.starts.get(start), index.starts.get(next)], match: index.starts.get(start),
    next: index.starts.get(next), previous: null,
  });
  catalog.replace('unused', []);
  now = 70;
  catalog.touch('first', index);
  catalog.replace('third', []);
  assert.equal(catalog.get('unused'), undefined);
  now = 105;
  assert.equal(catalog.get('first'), index);
  now = 171;
  assert.equal(catalog.get('first'), undefined);
  catalog.clear();
  assert.equal(catalog.get('third'), undefined);
});

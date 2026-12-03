import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveQueue } from '../archive-queue.mjs';
import { cachedCatalog, catalogDay, recordingCatalog, needsPlaybackCatalog } from '../recording-catalog.mts';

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
  const index = catalog.replace('first', { clips: [{ start, duration: 60, event: true },
    { start: next, duration: 60 }], partial: false });
  assert.deepEqual(catalogDay(index, null, start + 45), {
    timeZone: 'Asia/Jerusalem', date: '2026-11-28', days: ['2026-11-28', '2026-11-27'],
    eventDays: ['2026-11-28', '2026-11-27'], catalogStatus: 'complete', checkedAt: '1970-01-01T00:00:00.000Z',
    clips: [index.starts.get(start), index.starts.get(next)], match: index.starts.get(start),
    next: index.starts.get(next), previous: null,
  });
  catalog.replace('unused', { clips: [], partial: false });
  now = 70;
  catalog.touch('first', index);
  catalog.replace('third', { clips: [], partial: false });
  assert.equal(catalog.get('unused'), undefined);
  now = 105;
  assert.equal(catalog.get('first'), index);
  now = 171;
  assert.equal(catalog.get('first'), undefined);
  catalog.clear();
  assert.equal(catalog.get('third'), undefined);
});

test('continuation-only dates and events survive both DST transition nights', () => {
  for (const [before, change, dates] of [
    ['2026-03-26T23:59:30+02:00', '2026-03-27T01:59:30+02:00', ['2026-03-27', '2026-03-26']],
    ['2026-10-24T23:59:30+03:00', '2026-10-25T01:59:30+03:00', ['2026-10-25', '2026-10-24']],
  ]) {
    const clip = time => ({ start: Date.parse(time) / 1000, duration: 90, event: true });
    const crossing = clip(before), clockChange = clip(change);
    const store = recordingCatalog();
    const alone = store.replace('lens', { clips: [crossing], partial: false });
    assert.deepEqual(alone.days, dates);
    assert.deepEqual(alone.eventDays, dates);
    assert.deepEqual(catalogDay(alone, dates[0]).clips, [crossing]);
    const index = store.replace('lens', { clips: [crossing, clockChange], partial: false });
    assert.deepEqual(catalogDay(index, null, clockChange.start + 45).match, clockChange);
  }
});

test('a partial or malformed refresh preserves the last complete catalogue until a verified empty result', () => {
  const store = recordingCatalog();
  const clip = { start: 1794434100, duration: 60, event: true };
  const partial = store.replace('lens', { clips: [clip], partial: true });
  assert.equal(catalogDay(partial, null).catalogStatus, 'partial');
  const complete = store.replace('lens', { clips: [clip], partial: false });
  assert.throws(() => store.replace('lens', null), { message: 'archiveCatalogInvalid' });
  assert.throws(() => store.replace('lens', { clips: [{ ...clip, duration: -1 }], partial: false }),
    { message: 'archiveCatalogInvalid' });
  assert.equal(store.stale('lens'), complete);
  assert.equal(store.replace('lens', { clips: [clip], partial: true }), complete);
  assert.equal(catalogDay(complete, null).catalogStatus, 'stale');
  assert.deepEqual(catalogDay(complete, null).clips, [clip]);
  const empty = catalogDay(store.replace('lens', { clips: [], partial: false }), null);
  assert.equal(empty.catalogStatus, 'complete');
  assert.equal(empty.date, null);
  assert.deepEqual(empty.clips, []);
});

test('reading a recording index does not extend its freshness or absolute retention', () => {
  let time = 0;
  const store = recordingCatalog({ now: () => time, lifetime: 90, maxAge: 60, retryAfter: 20, maxRetention: 150 });
  const index = store.replace('lens', { clips: [], partial: false });
  time = 50;
  store.touch('lens', store.get('lens'));
  assert.equal(store.needsRefresh(index), false);
  time = 61;
  assert.equal(store.needsRefresh(store.get('lens')), true);
  assert.equal(catalogDay(index, null).checkedAt, new Date(0).toISOString());
  store.stale('lens');
  time = 75;
  assert.equal(store.needsRefresh(index), false);
  store.touch('lens', index);
  time = 130;
  store.touch('lens', store.get('lens'));
  assert.equal(store.needsRefresh(index), true);
  time = 150;
  assert.equal(store.get('lens'), undefined);
});

test('continuous playback revalidates an exact miss after absolute retention without pinning the catalogue', () => {
  let now = 0;
  const store = recordingCatalog({ now: () => now });
  const clip = { start: 1794434100, duration: 60, event: false };
  const missing = () => needsPlaybackCatalog(store.get('lens'), clip.start, store.needsRefresh);
  store.replace('lens', { clips: [clip], partial: false });
  for (now = 300000; now < 3600000; now += 300000) {
    assert.equal(missing(), false);
    store.touch('lens', store.get('lens'));
  }
  assert.equal(missing(), true);
  store.replace('lens', { clips: [{ ...clip, start: clip.start + 1 }], partial: false });
  assert.equal(missing(), false);
  assert.equal(store.get('lens').starts.get(clip.start), undefined);
  now += 61000;
  assert.equal(missing(), true);
  store.stale('lens');
  assert.equal(missing(), false);
});

test('cache-only distinguishes absent, empty, partial and stale indexes without extending retention', () => {
  let now = 0;
  const cache = recordingCatalog({ now: () => now, maxAge: 10, lifetime: 30 });
  const query = new URLSearchParams('cacheOnly=1');
  const clip = { start: 1795543200, duration: 60 };
  assert.equal(cachedCatalog(cache.get('group:0'), query).catalogStatus, 'miss');
  cache.replace('group:1', { clips: [], partial: false });
  cache.replace('group:0', { clips: [clip], partial: true });
  assert.deepEqual(cachedCatalog(cache.get('group:1'), query).clips, []);
  assert.equal(cachedCatalog(cache.get('group:1'), query).catalogStatus, 'complete');
  assert.equal(cachedCatalog(cache.get('group:0'), query).catalogStatus, 'partial');
  now = 20;
  assert.equal(cachedCatalog(cache.get('group:0'), query).catalogStatus, 'stale');
  assert.equal(cachedCatalog(cache.get('group:0'), query).partial, true);
  assert.equal(cachedCatalog(cache.get('group:0'), query).checkedAt, new Date(0).toISOString());
  now = 30;
  assert.equal(cachedCatalog(cache.get('group:0'), query).catalogStatus, 'miss');
  for (const flags of ['refresh=1', 'view=random', 'download=1', 'stream=1', 'cacheOnly=1', 'date=foo']) {
    assert.throws(() => cachedCatalog(undefined, new URLSearchParams('cacheOnly=1&' + flags)), { status: 400 });
  }
});

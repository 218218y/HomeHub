import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archiveQueue } from '../archive-queue.mts';
import { backgroundConnectionRecovery } from '../connection-recovery.mts';
import { createCameraOccupancy } from '../device-occupancy.mts';
import { idleCatalog } from '../idle-catalog.mts';
import { recordingListReader } from '../recording-list-reader.mts';

test('preempting a warm-up leaves the slot of its kind occupied until physical cleanup', async () => {
  const scheduler = idleCatalog();
  const viewer = new AbortController();
  const entered = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const running = scheduler.run(
    'camera-a',
    viewer.signal,
    async signal => {
      const stop = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      entered.resolve();
      await stop;
      await cleaned.promise;
    },
    'catalogue',
  );
  await entered.promise;
  assert.equal(scheduler.preempt('camera-b'), undefined);
  const release = scheduler.preempt('camera-a');
  assert.equal(
    scheduler.run('camera-b', viewer.signal, () => assert.fail(), 'catalogue'),
    undefined,
  );
  assert.equal(
    scheduler.run('camera-a', viewer.signal, () => assert.fail()),
    undefined,
  );
  cleaned.resolve();
  await Promise.all([release, running]);
  let read = false;
  await scheduler.run('camera-b', viewer.signal, async () => {
    read = true;
  });
  assert.equal(read, true);
  await scheduler.close();
  assert.equal(
    scheduler.run('camera-a', viewer.signal, () => assert.fail()),
    undefined,
  );
});
import {
  cachedCatalog,
  catalogDay,
  recordingCatalog,
  needsLookupCatalog,
  needsPlaybackCatalog,
} from '../recording-catalog.mts';
import { recordingCatalogRefresh } from '../recording-catalog-refresh.mts';
import { recordingCatalogDisk } from '../recording-catalog-disk.mts';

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
  await assert.rejects(
    queue.run('camera', signal, () => {}),
    { status: 429 },
  );
  await assert.rejects(
    queue.run('third', signal, () => {}),
    { status: 429 },
  );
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
  const queued = assert.rejects(
    queue.run('camera', signal, () => assert.fail('shutdown job ran')),
    { status: 503 },
  );
  queue.close();
  await queued;
  assert.equal(queue.size, 1);
  await assert.rejects(
    queue.run('other', signal, () => {}),
    { status: 503 },
  );
  gate.resolve();
  await active;
  assert.equal(queue.size, 0);
});

test('queued playback takes precedence over catalogues and an urgent lookup can promote its shared job', async () => {
  const queue = archiveQueue({ perCamera: 5 });
  const gate = Promise.withResolvers();
  const signal = new AbortController().signal;
  const order = [];
  const run = (name, options) => queue.run('camera', signal, () => order.push(name), options);
  const active = queue.run('camera', signal, () => gate.promise);
  const first = run('first catalogue', { catalogue: true });
  let promote;
  const second = run('promoted catalogue', {
    catalogue: true,
    onPromote: value => {
      promote = value;
    },
  });
  const playback = run('playback');
  promote();
  gate.resolve();
  await Promise.all([active, first, second, playback]);
  assert.deepEqual(order, ['playback', 'promoted catalogue', 'first catalogue']);
});

test('twenty catalogue subscribers share one attempt and the first subscriber can leave safely', async () => {
  const refreshes = recordingCatalogRefresh();
  const result = Promise.withResolvers();
  const original = new AbortController();
  const subscriber = new AbortController().signal;
  let calls = 0,
    worker;
  const options = {
    cancelWhenUnobserved: true,
    read(signal) {
      calls++;
      worker = signal;
      return result.promise;
    },
    fallback(error) {
      throw error;
    },
  };
  const first = assert.rejects(refreshes.refresh('lens', original.signal, options), { name: 'AbortError' });
  const others = Array.from({ length: 19 }, () => refreshes.refresh('lens', subscriber, options));
  original.abort();
  await first;
  assert.equal(calls, 1);
  assert.equal(worker.aborted, false);
  assert.equal(refreshes.state('lens').refreshing, true);
  result.resolve({ value: 'index', partial: false });
  assert.deepEqual(await Promise.all(others), Array(19).fill('index'));
  assert.equal(refreshes.state('lens').lastRefresh, 'complete');
});

test('abandoned standalone reads release before a new attempt, while session work survives its subscriber', async () => {
  const refreshes = recordingCatalogRefresh();
  for (const cancelWhenUnobserved of [true, false]) {
    const request = new AbortController();
    const cleanup = Promise.withResolvers();
    let calls = 0,
      signal;
    const options = {
      cancelWhenUnobserved,
      read(worker) {
        calls++;
        signal = worker;
        return cleanup.promise;
      },
      fallback(error) {
        throw error;
      },
    };
    const aborted = assert.rejects(refreshes.refresh('lens', request.signal, options), { name: 'AbortError' });
    await Promise.resolve();
    request.abort();
    await aborted;
    assert.equal(signal.aborted, cancelWhenUnobserved);
    const next = refreshes.refresh('lens', new AbortController().signal, options);
    assert.equal(calls, 1);
    cleanup.resolve({ value: 'index', partial: false });
    assert.equal(await next, 'index');
    assert.equal(calls, cancelWhenUnobserved ? 2 : 1);
  }
});

test('a cold failure is backed off by identity and shutdown cancels pending work', async () => {
  let time = 100;
  const refreshes = recordingCatalogRefresh({ now: () => time, retryAfter: 10 });
  const subscriber = new AbortController().signal;
  const unavailable = new Error('read failed');
  let calls = 0;
  const failure = {
    cancelWhenUnobserved: false,
    read() {
      calls++;
      throw unavailable;
    },
    fallback(error) {
      throw error;
    },
  };
  const refresh = key => assert.rejects(refreshes.refresh(key, subscriber, failure), unavailable);
  await refresh('first');
  await refresh('first');
  await refresh('second');
  assert.equal(calls, 2);
  assert.equal(refreshes.state('first').retryAt, new Date(110).toISOString());
  time = 111;
  await refresh('first');
  assert.equal(calls, 3);
  assert.equal(refreshes.state('first').retryAt, new Date(131).toISOString());
  const gate = Promise.withResolvers();
  const active = assert.rejects(refreshes.refresh('third', subscriber, { ...failure, read: () => gate.promise }), {
    status: 503,
  });
  await Promise.resolve();
  void refreshes.close();
  gate.resolve({ value: 'old', partial: false });
  await active;
  assert.equal(refreshes.state('third').lastRefresh, null);
});

test('persisted catalogues are stale, scoped and bounded by the original verification time', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homehub-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, 'catalog.json'));
  const lens = 'a'.repeat(64),
    other = 'b'.repeat(64);
  let time = Date.parse('2026-12-04T12:00:00Z');
  const checked = new Date(time).toISOString();
  const now = () => time;
  const memory = recordingCatalog({ now });
  const store = recordingCatalogDisk(file, now);
  const clip = { start: 1796385550, duration: 60, event: true };
  await store.remember(lens, memory.replace(lens, { clips: [clip], partial: false }));
  await store.remember(other, memory.replace(other, { clips: [clip], partial: true }));
  await store.drain();
  const bytes = await readFile(file);
  time += 1000;
  const reopened = recordingCatalogDisk(file, now);
  assert.deepEqual(catalogDay(await reopened.get(lens), null).clips, [clip]);
  assert.equal(catalogDay(await reopened.get(lens), null).catalogStatus, 'stale');
  assert.equal(catalogDay(await reopened.get(lens), null).checkedAt, checked);
  assert.equal((await reopened.get(other)).partial, true);
  assert.equal(catalogDay(await reopened.get(other), null).catalogStatus, 'stale');
  time += 300000;
  assert.equal(await reopened.get(other), undefined);
  time += 3600000;
  assert.equal(await reopened.get(lens), undefined);
  time = Date.parse(checked) - 1000;
  assert.equal(await recordingCatalogDisk(file, now).get(lens), undefined);
  await writeFile(file, bytes.subarray(0, 20));
  assert.equal(await recordingCatalogDisk(file, now).get(lens), undefined);
});

test('the recording index links across midnight and expires or evicts unused channel indexes', () => {
  const seconds = time => Date.parse(time) / 1000;
  const start = seconds('2026-11-27T23:59:30+02:00');
  const next = seconds('2026-11-28T00:03:00+02:00');
  let now = 0;
  const catalog = recordingCatalog({ capacity: 2, lifetime: 100, now: () => now });
  const index = catalog.replace('first', {
    clips: [
      { start, duration: 60, event: true },
      { start: next, duration: 60 },
    ],
    partial: false,
  });
  assert.deepEqual(catalogDay(index, null, start + 45), {
    timeZone: 'Asia/Jerusalem',
    date: '2026-11-28',
    days: ['2026-11-28', '2026-11-27'],
    eventDays: ['2026-11-28', '2026-11-27'],
    catalogStatus: 'complete',
    checkedAt: '1970-01-01T00:00:00.000Z',
    clips: [index.starts.get(start), index.starts.get(next)],
    match: index.starts.get(start),
    next: index.starts.get(next),
    previous: null,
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
    const crossing = clip(before),
      clockChange = clip(change);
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
  assert.throws(() => store.replace('lens', { clips: [{ ...clip, duration: -1 }], partial: false }), {
    message: 'archiveCatalogInvalid',
  });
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

test('jumping to a settled recording does not read the card again, while a recent or unknown time does', () => {
  let now = 0;
  const store = recordingCatalog({ now: () => now });
  const clips = Array.from({ length: 60 }, (_, index) => ({
    start: 1794434100 + index * 60,
    duration: 60,
    event: false,
  }));
  store.replace('lens', { clips, partial: false });
  const needed = at => needsLookupCatalog(store.get('lens'), at, store.needsRefresh, now);
  assert.equal(needed(clips[0].start - 5), false, 'a list just read is never read again');
  const afterLast = clips.at(-1).start + 60;
  assert.equal(needed(afterLast), false, 'a list just read is never read again');
  now = 15000;
  assert.equal(needed(afterLast), true, 'a minute that ended since then is asked for');
  assert.equal(needed(afterLast - 1), false);
  now = 120000;
  assert.equal(needed(clips[3].start + 7), false);
  assert.equal(needed(clips.at(-2).start), true, 'the newest recordings may have continued');
  assert.equal(needed(clips[0].start - 5), true, 'an unknown time needs the card');
  now = 600000;
  assert.equal(needed(clips[3].start + 7), true, 'an old list is confirmed once');
  assert.equal(needsLookupCatalog(undefined, clips[3].start, store.needsRefresh, now), true);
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

test('a shared failed refresh applies fallback independently for every subscriber', async () => {
  for (const reverse of [false, true]) {
    const refreshes = recordingCatalogRefresh();
    const gate = Promise.withResolvers();
    const failure = new Error('native read failed');
    let calls = 0;
    const signal = new AbortController().signal;
    const options = {
      cancelWhenUnobserved: true,
      read() {
        calls++;
        return gate.promise;
      },
    };
    const cached = () => refreshes.refresh('lens', signal, { ...options, fallback: () => 'stale' });
    const strict = () =>
      assert.rejects(
        refreshes.refresh('lens', signal, {
          ...options,
          fallback(error) {
            throw error;
          },
        }),
        failure,
      );
    let a, b;
    if (reverse) {
      b = strict();
      a = cached();
    } else {
      a = cached();
      b = strict();
    }
    gate.reject(failure);
    assert.equal(await a, 'stale');
    await b;
    assert.equal(calls, 1);
    assert.equal(refreshes.state('lens').lastRefresh, 'failed');
  }
});

test('refresh capacity bounds distinct active jobs but still admits shared subscribers', async () => {
  const refreshes = recordingCatalogRefresh({ activeCapacity: 1 });
  const gate = Promise.withResolvers();
  const signal = new AbortController().signal;
  const options = {
    cancelWhenUnobserved: false,
    read: () => gate.promise,
    fallback(error) {
      throw error;
    },
  };
  const first = refreshes.refresh('first', signal, options);
  const joined = refreshes.refresh('first', signal, options);
  await assert.rejects(refreshes.refresh('other', signal, options), { status: 429 });
  gate.resolve({ value: 'ok', partial: false });
  assert.deepEqual(await Promise.all([first, joined]), ['ok', 'ok']);
  assert.equal(await refreshes.refresh('other', signal, options), 'ok');
});

test('refresh drain waits for cancelled worker cleanup before completing', async () => {
  const refreshes = recordingCatalogRefresh();
  const entered = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const signal = new AbortController().signal;
  const work = assert.rejects(
    refreshes.refresh('lens', signal, {
      cancelWhenUnobserved: false,
      async read(worker) {
        entered.resolve(worker);
        await cleanup.promise;
        return { value: 'old', partial: false };
      },
      fallback(error) {
        throw error;
      },
    }),
    { status: 503 },
  );
  const worker = await entered.promise;
  let drained = false;
  const closing = refreshes.close().then(() => {
    drained = true;
  });
  assert.equal(worker.aborted, true);
  await Promise.resolve();
  assert.equal(drained, false);
  cleanup.resolve();
  await Promise.all([work, closing]);
  assert.equal(refreshes.state('lens').refreshing, false);
  assert.equal(refreshes.state('lens').lastRefresh, null);
});

import { createRecordingCatalogService, recordingIndexKey } from '../recording-catalog-service.mts';
import { createCameraEvents } from '../camera-events.mts';
import { boundedCameraWork } from '../bounded-camera-work.mts';

test('catalogue publication distinguishes a retained complete snapshot from a partial refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homehub-catalog-service-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let time = 1700000000000;
  const service = createRecordingCatalogService(pathToFileURL(join(dir, 'index.json')), () => time);
  const signal = new AbortController().signal;
  const key = recordingIndexKey({ did: 'physical', lens: '0', model: 'model' }, 'revision');
  const clip = { start: 1700000000, duration: 60, event: true };
  const full = service.publish(key, { clips: [clip], partial: false }, signal);
  time += 60001;
  const result = await service.refresh(key, signal, {
    cancelWhenUnobserved: false,
    async read(worker) {
      return { value: service.publish(key, { clips: [clip], partial: true }, worker), partial: true };
    },
    fallback(error) {
      throw error;
    },
  });
  assert.equal(result, full);
  const status = service.afterRefresh(key, result, 300000);
  assert.equal(status.status, 'deferred');
  assert.equal(status.lastRefresh, 'partial');
  assert.equal(status.retryInMs, 15000);
  assert.equal(status.checkedAt, new Date(1700000000000).toISOString());
  time += 15001;
  await service.refresh(key, signal, {
    cancelWhenUnobserved: false,
    async read() {
      return { value: full, partial: false, observed: false };
    },
    fallback(error) {
      throw error;
    },
  });
  assert.equal(service.state(key).lastRefresh, 'partial');
  await service.close();
  assert.throws(() => service.publish(key, { clips: [], partial: false }, signal), { status: 503 });
});

test('format invalidation drops both lens indexes and preserves other cameras across restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homehub-card-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, 'index.json'));
  const service = createRecordingCatalogService(file);
  const lens = (did, l) => recordingIndexKey({ did, model: 'model', lens: l }, 'revision');
  const keys = [lens('device', '0'), lens('device', '1')];
  const other = lens('different', '0');
  const signal = new AbortController().signal;
  const clip = { start: 1700000000, duration: 60 };
  for (const key of [...keys, other]) service.publish(key, { clips: [clip], partial: false }, signal);
  await service.forget(keys);
  for (const key of keys) assert.equal(await service.current(key), undefined);
  await service.close();
  const restarted = createRecordingCatalogService(file);
  for (const key of keys) assert.equal(await restarted.current(key), undefined);
  assert.ok(await restarted.current(other));
  await restarted.close();
});

test('bounded camera read pool grants FIFO slots, rejects overload and removes cancelled waiters', async () => {
  const pool = boundedCameraWork(1, 2);
  const hold = Promise.withResolvers();
  const signal = new AbortController().signal;
  const cancel = new AbortController();
  const order = [];
  const first = pool.run(signal, () => hold.promise);
  const second = assert.rejects(
    pool.run(cancel.signal, async () => assert.fail('cancelled work ran')),
    { name: 'AbortError' },
  );
  const third = pool.run(signal, async () => order.push('third'));
  await assert.rejects(
    pool.run(signal, async () => {}),
    { status: 429 },
  );
  cancel.abort();
  await second;
  const fourth = pool.run(signal, async () => order.push('fourth'));
  assert.equal(pool.active, 1);
  assert.equal(pool.waiting, 2);
  hold.resolve();
  await Promise.all([first, third, fourth]);
  assert.deepEqual(order, ['third', 'fourth']);
  assert.equal(pool.active, 0);
  assert.equal(pool.waiting, 0);
});

test('camera events coalesce reads, hide cloud identifiers and reject old revision or wrong lens references', async () => {
  const target = { did: 'physical', model: 'mxiang.camera.c500os', lens: '0', recordings: true };
  const begin = 1700000000000;
  const signal = new AbortController().signal;
  let revision = 'a',
    eventCalls = 0,
    imageCalls = 0;
  const service = createCameraEvents({
    secret: Buffer.alloc(32),
    now: () => begin + 2000,
    currentRevision: async () => revision,
    async runTool(_target, op) {
      if (op === 'cameraEventImage') {
        imageCalls++;
        return Buffer.from([255, 216, 255, 217]);
      }
      eventCalls++;
      return Buffer.from(
        JSON.stringify({
          partial: false,
          events: [
            { atMs: begin + 1000, kind: 'person', image: { fileId: 'private', storeId: 'secret' }, extra: 'hidden' },
          ],
        }),
      );
    },
  });
  const params = new URLSearchParams({ begin: String(begin), end: String(begin + 2000) });
  const [first, second] = await Promise.all([
    service.events(target, revision, params, signal),
    service.events(target, revision, params, signal),
  ]);
  assert.deepEqual(first, second);
  assert.equal(eventCalls, 1);
  assert.equal(first.scope, 'device');
  const ref = first.events[0].imageRef;
  assert.match(ref, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(first.events[0]).sort(), ['atMs', 'imageRef', 'kind']);
  const query = new URLSearchParams({ ref });
  await assert.rejects(service.image({ ...target, lens: '1' }, revision, query, signal), { status: 410 });
  const images = await Promise.all([
    service.image(target, revision, query, signal),
    service.image(target, revision, query, signal),
  ]);
  assert.deepEqual(images[0], images[1]);
  assert.equal(imageCalls, 1);
  revision = 'b';
  await assert.rejects(service.image(target, revision, query, signal), { status: 410 });
  await assert.rejects(service.image(target, 'a', query, signal), { status: 410 });
  await assert.rejects(service.events(target, 'a', params, signal), { status: 410 });
  await service.close();
  assert.equal(service.health().imageBytes, 0);
  assert.equal(service.health().imageReferences, 0);
  await assert.rejects(service.events(target, revision, params, signal), { status: 503 });
});

test('a malformed native event document is rejected without publishing partial private data', async () => {
  const begin = 1700000000000;
  const target = { did: 'physical', lens: '0', model: 'model', recordings: true };
  const service = createCameraEvents({
    secret: Buffer.alloc(32),
    now: () => begin + 2000,
    currentRevision: async () => 'a',
    async runTool() {
      return Buffer.from(
        JSON.stringify({
          partial: false,
          events: [{ atMs: begin + 1, kind: 'person', image: { fileId: 'private', storeId: 'secret' } }, null],
        }),
      );
    },
  });
  await assert.rejects(
    service.events(
      target,
      'a',
      new URLSearchParams({ begin: String(begin), end: String(begin + 2000) }),
      new AbortController().signal,
    ),
    { message: 'cameraEventsUnavailable', status: 502 },
  );
  assert.equal(service.health().eventEntries, 0);
  assert.equal(service.health().imageReferences, 0);
  await service.close();
});

test('a revision change during native event work prevents publication even when the worker returns valid data', async () => {
  const begin = 1700000000000;
  const target = { did: 'physical', lens: '0', model: 'model', recordings: true };
  const started = Promise.withResolvers(),
    result = Promise.withResolvers();
  let revision = 'a';
  const service = createCameraEvents({
    secret: Buffer.alloc(32),
    now: () => begin + 2000,
    currentRevision: async () => revision,
    async runTool() {
      started.resolve();
      return result.promise;
    },
  });
  const work = assert.rejects(
    service.events(
      target,
      'a',
      new URLSearchParams({ begin: String(begin), end: String(begin + 2000) }),
      new AbortController().signal,
    ),
    { status: 410 },
  );
  await started.promise;
  revision = 'b';
  result.resolve(
    Buffer.from(
      JSON.stringify({
        partial: false,
        events: [{ atMs: begin + 1, kind: 'person', image: { fileId: 'private', storeId: 'secret' } }],
      }),
    ),
  );
  await work;
  assert.equal(service.health().eventEntries, 0);
  assert.equal(service.health().imageReferences, 0);
  await service.close();
});

test('a fast video and a catalogue read different cameras together, and never one camera twice', async () => {
  const idle = idleCatalog();
  const held = signal =>
    new Promise(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', resolve);
    });
  const page = new AbortController();
  const catalogue = idle.run('yard', page.signal, held, 'catalogue');
  assert.equal(idle.run('yard', page.signal, held, 'fastVideo'), undefined);
  const video = idle.run('door', page.signal, held, 'fastVideo');
  assert.equal(idle.run('lobby', page.signal, held, 'fastVideo'), undefined);
  assert.equal(idle.run('lobby', page.signal, held, 'catalogue'), undefined);
  const asked = idle.run('lobby', page.signal, held);
  assert.ok(asked, 'a list that somebody waits for does not queue behind the background');
  assert.equal(idle.preempt('yard', 'fastVideo'), undefined);
  await idle.preempt('yard');
  await catalogue;
  assert.ok(idle.run('yard', page.signal, held, 'catalogue'), 'a fast video does not delay the reading of a catalogue');
  await idle.close();
  await Promise.all([video, asked]);
});

test('the list of recordings is read beside a live picture, and gives way to everything else', async () => {
  const target = { group: 'yard' };
  const never = new AbortController().signal;
  const idleReads = idleCatalog();
  const power = { load: async () => {}, assertPowered() {} };
  const backgroundRecovery = backgroundConnectionRecovery();
  const occupancy = createCameraOccupancy({
    power,
    idleReads,
    backgroundRecovery,
    readEngineStreams: async () => ({}),
  });
  let projecting = false;
  const lists = recordingListReader({
    occupancy,
    idleReads,
    power,
    backgroundRecovery,
    addressProjecting: () => projecting,
  });
  const events = [];
  const list = () =>
    idleReads.run(target.group, never, async signal => {
      while (!signal.aborted) await new Promise(resolve => setImmediate(resolve));
      events.push('list ended');
    });
  const hold = async session => {
    const opened = Promise.withResolvers();
    const end = Promise.withResolvers();
    const done = occupancy.exclusive(
      target,
      never,
      async () => {
        events.push('camera opened');
        opened.resolve();
        await end.promise;
      },
      session,
    );
    await opened.promise;
    return async () => {
      end.resolve();
      await done;
    };
  };

  let reading = list();
  const closeLive = await hold({ owner: 'viewer' });
  assert.deepEqual(events, ['camera opened'], 'a picture that opens leaves the list alone');
  assert.equal(lists.obstacle(target), undefined);
  await closeLive();
  for (const [session, reason] of [
    [{ owner: 'viewer', review: true }, 'archiveInUse'],
    [undefined, 'cameraBusy'],
  ]) {
    events.length = 0;
    const release = await hold(session);
    await reading;
    assert.deepEqual(events, ['list ended', 'camera opened']);
    assert.equal(lists.obstacle(target), reason);
    await assert.rejects(lists.read(target, never), { message: reason, status: 409 });
    await release();
    assert.equal(lists.obstacle(target), undefined);
    reading = list();
  }
  projecting = true;
  assert.equal(lists.obstacle(target), 'cameraBusy');
  await idleReads.close();
  await reading;
});

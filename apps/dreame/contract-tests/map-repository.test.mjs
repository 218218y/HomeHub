import test from 'node:test';
import assert from 'node:assert/strict';
import { MapRepository, mapResource } from '../apps/web/src/map-repository.ts';
import { driveTargetMap, selectMaps } from '../apps/web/src/mapSelection.ts';

const req = (device = 'robot', id = '1', revision = 'v1') => ({ device, id, revision });
const geometry = ({ device: deviceId, id, revision }, name = 'Floor') => ({
  deviceId,
  id,
  revision,
  name,
  rotation: 0,
  bounds: [0, 0, 100, 100],
  rooms: [],
  shapes: [],
  carpet: [],
  noGo: [],
  walls: [],
});
const flush = () => new Promise(resolve => setImmediate(resolve));
function harness() {
  const calls = [];
  const store = new MapRepository(
    (request, signal) => new Promise((resolve, reject) => calls.push({ request, signal, resolve, reject })),
  );
  const read = request => mapResource(store.getSnapshot(), request.device, request.id, request.revision);
  return { store, calls, read };
}

test('dashboard and drive share one in-flight read and the same exact map object', async () => {
  const { store, calls, read } = harness();
  const request = req();
  const releaseA = store.watch(request);
  const releaseB = store.watch(request);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request, request);
  releaseA();
  assert.equal(calls[0].signal.aborted, false);
  const map = geometry(request);
  calls[0].resolve(map);
  await flush();
  assert.equal(read(request).map, map);
  assert.equal(read(request).current, true);
  releaseB();
  const releaseC = store.watch(request);
  assert.equal(calls.length, 1);
  releaseC();
});

test('last subscriber release cancels an outstanding read and old completion cannot replace its successor', async () => {
  const { store, calls, read } = harness();
  const request = req();
  const release = store.watch(request);
  release();
  release();
  assert.equal(calls[0].signal.aborted, true);
  const releaseNew = store.watch(request);
  calls[1].resolve(geometry(request, 'new'));
  await flush();
  calls[0].resolve(geometry(request, 'old'));
  await flush();
  assert.equal(read(request).map.name, 'new');
  releaseNew();
});

test('previous geometry is presentation only until exact requested revision is verified', async () => {
  const { store, calls, read } = harness();
  const a = req(),
    b = req('robot', '1', 'v2');
  const releaseA = store.watch(a);
  calls[0].resolve(geometry(a));
  await flush();
  releaseA();
  const releaseB = store.watch(b);
  const active = { id: b.id, revision: b.revision, name: 'Floor' };
  assert.equal(read(b).map.revision, 'v1');
  assert.equal(read(b).current, false);
  assert.equal(driveTargetMap(active, read(b)), undefined);
  calls[1].resolve(geometry(a));
  await flush();
  assert.equal(read(b).error, true);
  assert.equal(driveTargetMap(active, read(b)), undefined);
  store.retry(b);
  calls[2].resolve(geometry(b));
  await flush();
  assert.equal(read(b).error, false);
  assert.deepEqual(driveTargetMap(active, read(b)), { id: '1', revision: 'v2' });
  releaseB();
});

test('newer revision stays authoritative when an older revision finishes later', async () => {
  const { store, calls, read } = harness();
  const a = req(),
    b = req('robot', '1', 'v2');
  const releaseA = store.watch(a),
    releaseB = store.watch(b);
  calls[1].resolve(geometry(b));
  await flush();
  calls[0].resolve(geometry(a));
  await flush();
  assert.equal(read(b).map.revision, 'v2');
  assert.equal(read(b).current, true);
  releaseA();
  releaseB();
});

test('clear invalidates all ownership even when the next session requests the identical map', async () => {
  const { store, calls, read } = harness();
  const request = req();
  const release = store.watch(request);
  const previous = store.getSnapshot().generation;
  store.clear();
  assert.equal(store.getSnapshot().generation, previous + 1);
  assert.equal(calls[0].signal.aborted, true);
  const releaseNew = store.watch(request);
  release(); // old cleanup must not affect the replacement
  assert.equal(calls[1].signal.aborted, false);
  calls[0].resolve(geometry(request, 'old session'));
  await flush();
  assert.equal(read(request).map, undefined);
  calls[1].resolve(geometry(request, 'new session'));
  await flush();
  assert.equal(read(request).map.name, 'new session');
  releaseNew();
});

test('cached geometry and failures never cross robot identities or map identities', async () => {
  const { store, calls, read } = harness();
  const request = req();
  const release = store.watch(request);
  calls[0].resolve(geometry(request));
  await flush();
  release();
  assert.equal(read(req('other')).map, undefined);
  assert.equal(read(req('robot', '2')).map, undefined);
  const releaseOther = store.watch(req('other'));
  assert.deepEqual(calls[1].request, req('other'));
  // The floor ID and revision can be identical on two robots.
  calls[1].resolve(geometry(request));
  await flush();
  assert.equal(read(req('other')).map, undefined);
  assert.equal(read(req('other')).current, false);
  assert.equal(read(req('other')).error, true);
  assert.equal(read(request).error, false);
  releaseOther();
  assert.equal(read(req('other')).error, false);
});

test('bounded cache pins active geometry and removes old inactive entries', async () => {
  const store = new MapRepository(async request => geometry(request));
  const pin = store.watch(req());
  await flush();
  for (let id = 2; id <= 20; id++) {
    const release = store.watch(req('robot', String(id)));
    await flush();
    release();
  }
  const state = store.getSnapshot();
  assert.equal(state.entries.size, 12);
  assert.equal(mapResource(state, 'robot', '1', 'v1').current, true);
  assert.equal(mapResource(state, 'robot', '2', 'v1').map, undefined);
  assert.equal(mapResource(state, 'robot', '20', 'v1').current, true);
  pin();
});

test('explicit null navigation remains authoritative over a cached active floor', () => {
  const active = { id: '1', revision: 'v1', name: 'Floor' };
  assert.equal(selectMaps({ maps: [active], activeMap: active.id, navigationMap: null }, '').navigation, undefined);
  assert.equal(selectMaps({ maps: [active], activeMap: active.id }, '').navigation, active);
});

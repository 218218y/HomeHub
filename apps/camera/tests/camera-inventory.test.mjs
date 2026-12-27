import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createInventoryReader,
  decodeInventory,
  decodeInventoryPreview,
  inventoryChanges,
  initialRecordingSelection,
  recordingSelectionBlock,
  orderCameraInventory,
} from '../public/camera-inventory.js';

const id = n => n.toString(16).padStart(24, '0');
const row = (n, group = id(n)) => ({
  id: id(n),
  name: `מצלמה ${n}`,
  layoutId: 'device-' + id(n),
  alias: '',
  room: 'חוץ',
  membership: ['xiaomi'],
  go2rtcAvailable: false,
  go2rtcConfigured: false,
  features: { id: id(n), group, recordings: true, direct: true, talk: false, addressStatus: 'ready' },
});
const catalog = (cameras = [row(1)]) => ({
  cameras,
  inventoryAvailable: true,
  go2rtcAvailable: true,
  sources: { xiaomi: cameras.length ? 'fresh' : 'empty', go2rtc: 'empty' },
  revision: id(42),
  presentationIssue: null,
});
const deferred = () => {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { resolve, promise };
};

test('camera inventory validates complete rows before publication and rejects malformed capabilities and identities', () => {
  assert.deepEqual(decodeInventory(catalog()), catalog());
  const a = row(1),
    b = row(2);
  for (const payload of [
    null,
    [],
    { ...catalog(), inventoryAvailable: 'true' },
    { ...catalog(), cameras: {} },
    catalog([a, { ...b, name: null }]),
    catalog([a, { ...b, id: a.id }]),
    catalog([a, { ...b, layoutId: a.layoutId }]),
    catalog([{ ...a, id: '../stream' }]),
    catalog([{ ...a, features: { ...a.features, power: 'false' } }]),
    catalog([{ ...a, features: { ...a.features, id: b.id } }]),
    catalog([{ ...a, features: { ...a.features, group: [] } }]),
    catalog([{ ...a, membership: ['xiaomi', 'xiaomi'] }]),
    catalog([{ ...a, membership: ['unknown'] }]),
    catalog([{ ...a, features: { ...a.features, addressStatus: 'invalid' } }]),
    catalog([{ ...a, go2rtcAvailable: 1 }]),
    { ...catalog(), sources: { xiaomi: 'stale', go2rtc: 'empty' } },
  ]) {
    assert.throws(() => decodeInventory(payload), /אינה תקינה/);
  }
});

test('camera inventory preview and unverified native sources cannot authorize actions', () => {
  const a = row(1);
  const [preview] = decodeInventoryPreview({ cameras: [a] });
  assert.equal(preview.features, undefined);
  assert.equal(preview.go2rtcAvailable, undefined);
  assert.equal(preview.name, a.name);
  assert.throws(() => decodeInventoryPreview({ cameras: [a, { ...row(2), name: 42 }] }));
  const result = decodeInventory({
    ...catalog(),
    inventoryAvailable: false,
    sources: { xiaomi: 'stale', go2rtc: 'empty' },
  });
  assert.equal(result.cameras[0].features, undefined);
  const older = decodeInventory({
    inventoryAvailable: true,
    cameras: [{ id: a.id, name: a.name, features: { recordings: true } }],
  });
  assert.equal(older.cameras[0].layoutId, a.id);
  assert.equal(older.go2rtcAvailable, false);
  assert.equal(older.cameras[0].features.recordings, true);
});

test('camera inventory removal distinguishes missing sources from verified deletions', () => {
  const a = row(1),
    b = { ...row(2), membership: ['go2rtc'] },
    c = { ...row(3), membership: undefined };
  const stale = inventoryChanges([a, b, c], [row(4)], { xiaomi: 'stale', go2rtc: 'empty' });
  assert.deepEqual(stale.pending, [a.id, c.id]);
  assert.deepEqual(stale.removed, [b.id]);
  assert.deepEqual([...stale.pendingRows], [id(4)]);
  const fresh = inventoryChanges([a, b, c], [], { xiaomi: 'empty', go2rtc: 'empty' });
  assert.deepEqual(fresh.removed, [a.id, b.id, c.id]);
  assert.equal(fresh.pending.length, 0);
});

test('recording selection shares one physical-device and capacity rule for initial and interactive selection', () => {
  const a = row(1),
    b = row(2, a.features.group),
    c = row(3),
    d = row(4),
    e = row(5),
    f = row(6);
  const unsupported = { ...row(7), features: { recordings: false } };
  const cameras = [a, b, c, d, e, f, unsupported];
  assert.deepEqual(initialRecordingSelection(cameras, [unsupported.id, b.id, a.id, b.id, c.id, d.id, e.id, f.id]), [
    b,
    c,
    d,
    e,
    f,
  ]);
  assert.deepEqual(initialRecordingSelection(cameras, ['missing']), [a]);
  assert.deepEqual(initialRecordingSelection([unsupported], []), []);
  assert.equal(recordingSelectionBlock([a], a), 'selected');
  assert.equal(recordingSelectionBlock([a], b), 'physical');
  assert.equal(recordingSelectionBlock([a, c, d, e], f), undefined);
  assert.equal(
    recordingSelectionBlock(
      Array.from({ length: 5 }, (_, i) => row(i + 10)),
      f,
    ),
    'limit',
  );
  assert.equal(recordingSelectionBlock([], unsupported), 'unsupported');
  assert.equal(recordingSelectionBlock([a, c, d], e), undefined);
});

test('camera inventory cancellation fences body completion and holds ownership until cleanup', async () => {
  const body = deferred(),
    reading = deferred();
  let count = 0,
    signal;
  const published = [];
  const reader = createInventoryReader('/apps/camera', async (url, options) => {
    assert.equal(url, '/apps/camera/api/cameras');
    signal = options.signal;
    count++;
    if (count === 1)
      return new Response(
        new ReadableStream({
          pull() {
            reading.resolve();
            return body.promise;
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    return Response.json(catalog([row(2)]));
  });
  const pending = reader.read(5000, value => published.push(value));
  await reading.promise;
  reader.cancel();
  assert.equal(signal.aborted, true);
  assert.equal(await reader.read(5000, value => published.push(value)), 'busy');
  body.resolve(catalog());
  assert.equal(await pending, 'cancelled');
  assert.equal(published.length, 0);
  assert.equal(await reader.read(5000, value => published.push(value)), 'published');
  assert.deepEqual(published, [catalog([row(2)])]);
});

test('camera inventory timeout rejects late success and permits a fresh read only after settlement', async () => {
  const response = deferred(),
    expired = deferred();
  let count = 0;
  const reader = createInventoryReader('', async (_url, { signal }) => {
    if (++count === 1) {
      signal.addEventListener('abort', () => expired.resolve(), { once: true });
      return response.promise;
    }
    return Response.json(catalog());
  });
  const published = [];
  const pending = reader.read(10, value => published.push(value));
  // The platform's AbortSignal timeout is unref'ed; keep the test event loop alive.
  const keepAlive = delay(30);
  await expired.promise;
  assert.equal(await reader.read(100, value => published.push(value)), 'busy');
  response.resolve(Response.json(catalog()));
  await assert.rejects(pending, { name: 'TimeoutError' });
  await keepAlive;
  assert.equal(published.length, 0);
  assert.equal(await reader.read(1000, value => published.push(value)), 'published');
  assert.equal(published.length, 1);
});

test('camera inventory rejects non-success HTTP and malformed payloads without publishing partial data', async () => {
  const responses = [
    new Response('{}', { status: 503 }),
    new Response('bad json'),
    Response.json(catalog([row(1), { ...row(2), features: [] }])),
    Response.json(catalog()),
  ];
  const reader = createInventoryReader('', async () => responses.shift());
  let publications = 0;
  const publish = () => publications++;
  for (let i = 0; i < 3; i++) await assert.rejects(reader.read(1000, publish));
  assert.equal(publications, 0);
  assert.equal(await reader.read(1000, publish), 'published');
  assert.equal(publications, 1);
});

test('camera inventory cancels an unread response body delivered after page suspension', async () => {
  const response = deferred();
  let cancelled = false;
  const reader = createInventoryReader('', () => response.promise);
  const pending = reader.read(1000, () => assert.fail('suspended view cannot publish'));
  reader.cancel();
  response.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  assert.equal(await pending, 'cancelled');
  assert.equal(cancelled, true);
});

test('camera layout reset and saved order keep pending cards and exclude removed IDs', () => {
  const a = row(1),
    b = row(2),
    c = row(3);
  const inventory = [a, b, c]; // c is retained while its source is unavailable.
  assert.deepEqual(orderCameraInventory(inventory, [], [b.id, a.id, id(9)]), [b.id, a.id, c.id]);
  assert.deepEqual(orderCameraInventory(inventory, [c.layoutId, id(9), a.layoutId, a.id], [b.id, a.id]), [
    c.id,
    a.id,
    b.id,
  ]);
  assert.deepEqual(orderCameraInventory([], [a.layoutId], [a.id]), []);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { bindNativeArchive, noNativePlayer } from '../public/archive-native.js';

const testOrigin = 'http://127.0.0.1:43537';
const testBroker = 'http://127.0.0.1:43545';

const pairCode = 'e'.repeat(48);

function bind(t, request, endpoint = { origin: testOrigin, broker: testBroker }) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, testBroker);
    return request(parsed.pathname, options.body ? JSON.parse(options.body) : undefined);
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: testOrigin } });
  t.after(() =>
    previous ? Object.defineProperty(globalThis, 'location', previous) : Reflect.deleteProperty(globalThis, 'location'),
  );
  const transitions = [];
  const view = { ...noNativePlayer };
  const binding = bindNativeArchive({
    show: patch => Object.assign(view, patch),
    endpoint,
    selection: () => ({ camera: 'device-' + 'a'.repeat(24), at: 1750000000 }),
    beforeOpen: at => {
      transitions.push(['suspended', at]);
      return recovery => transitions.push(['restored', recovery ?? at]);
    },
  });
  return { binding, transitions, view };
}

test('Native playback stays unavailable without a trusted matching loopback endpoint', t => {
  for (const endpoint of [
    null,
    { origin: 'http://127.0.0.1:38737', broker: testBroker },
    { origin: testOrigin, broker: 'http://127.0.0.1:99999' },
    { origin: testOrigin, broker: testBroker + '/extra' },
  ]) {
    const { binding, view } = bind(t, () => assert.fail('Unexpected broker request'), endpoint);
    binding.enable(true);
    assert.equal(binding.active(), false);
    assert.equal(binding.actions, undefined);
    assert.deepEqual(view, noNativePlayer);
  }
});

test('lost VLC open reply restores playback only after the broker releases the same operation', async t => {
  const released = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  let operation;
  const { binding, transitions, view } = bind(t, async (path, body) => {
    if (path === '/status') return Response.json({ handoff: 1, state: 'ready' });
    if (path === '/open') {
      operation = body.operation;
      assert.match(operation, /^[a-f0-9]{32}$/);
      throw new TypeError('Connection dropped after dispatch');
    }
    assert.equal(path, '/stop');
    assert.deepEqual(body, { operation });
    stopping.resolve();
    await released.promise;
    return Response.json({ state: 'ready' });
  });
  const opened = binding.actions.open(pairCode);
  await stopping.promise;
  assert.deepEqual(transitions, [['suspended', 1750000000]]);
  assert.deepEqual([view.session, view.closing], [true, true]);
  released.resolve();
  await opened;
  assert.deepEqual(transitions, [
    ['suspended', 1750000000],
    ['restored', 1750000000],
  ]);
  assert.deepEqual([view.opening, view.session, view.closing], [false, false, false]);
});

test('closing a view during native open cancels even before it has a broker ID', async t => {
  const open = Promise.withResolvers();
  const opening = Promise.withResolvers();
  let operation;
  const { binding, transitions, view } = bind(t, async (path, body) => {
    if (path === '/status') return Response.json({ handoff: 1, state: 'ready' });
    if (path === '/open') {
      operation = body.operation;
      opening.resolve();
      return open.promise;
    }
    assert.deepEqual(body, { operation });
    return Response.json({ state: 'ready' });
  });
  const opened = binding.actions.open(pairCode);
  await opening.promise;
  await binding.close();
  open.resolve(Response.json({ id: '6'.repeat(32) }));
  await opened;
  assert.equal(binding.active(), false);
  assert.deepEqual([view.opening, view.session], [false, false]);
  assert.deepEqual(transitions, [['suspended', 1750000000]]);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { archiveBroker, cameraOrigin, companionEndpoints } from './archive-broker.mjs';

test('an isolated native player needs both ports and never inherits either production endpoint', () => {
  assert.deepEqual(companionEndpoints(), { origin: cameraOrigin, cameraPort: 38737, brokerPort: 40945 });
  assert.deepEqual(companionEndpoints('43537', '43545'), {
    origin: 'http://127.0.0.1:43537',
    cameraPort: 43537,
    brokerPort: 43545,
  });
  for (const args of [
    ['43537'],
    ['38737', '43545'],
    ['43537', '40945'],
    ['43537', '43537'],
    ['43537', '65536'],
    ['https://example.test', '43545'],
  ]) {
    assert.throws(() => companionEndpoints(...args), /isolated companion/);
  }
});

test('an isolated broker closes its listener and waits for the playback reader to release', async t => {
  const origin = 'http://127.0.0.1:43537';
  const secret = 'c'.repeat(48);
  const launched = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const released = Promise.withResolvers();
  const broker = archiveBroker({
    origin,
    secret,
    allowedCamera: async () => true,
    async launch({ signal }) {
      signal.addEventListener('abort', cancelled.resolve, { once: true });
      launched.resolve();
      await released.promise;
      return { reports: [], nativeExit: 0 };
    },
  });
  t.after(async () => {
    released.resolve();
    await broker.stop();
  });
  broker.server.listen(0, '127.0.0.1');
  await once(broker.server, 'listening');
  const endpoint = 'http://127.0.0.1:' + broker.server.address().port;
  const send = from =>
    fetch(endpoint + '/open', {
      method: 'POST',
      headers: { Origin: from, 'X-HomeHub-Archive-Pair': secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ camera: 'device-' + 'a'.repeat(24), at: 1750000000 }),
    });
  assert.equal((await send(cameraOrigin)).status, 403);
  assert.equal((await send(origin)).status, 202);
  await launched.promise;
  let finished = false;
  const stopping = broker.stop().then(() => {
    finished = true;
  });
  await cancelled.promise;
  assert.equal(finished, false);
  await assert.rejects(fetch(endpoint + '/status'));
  released.resolve();
  await stopping;
  assert.equal(finished, true);
});

test('the broker requires an authenticated local owner and cancels only its selected generation', async () => {
  const secret = 'd'.repeat(48);
  const camera = 'device-' + 'a'.repeat(24);
  const launched = Promise.withResolvers();
  const at = 1750000000;
  const broker = archiveBroker({
    secret,
    allowedCamera: async value => value === camera,
    launch(values) {
      launched.resolve(values);
      return new Promise(resolve =>
        values.signal.addEventListener('abort', () => resolve({ reports: [], nativeExit: 0 }), { once: true }),
      );
    },
  });
  broker.server.listen(0, '127.0.0.1');
  await once(broker.server, 'listening');
  const url = 'http://127.0.0.1:' + broker.server.address().port;
  const request = (path, body, origin = cameraOrigin, key = secret) =>
    fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, 'X-HomeHub-Archive-Pair': key, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
  try {
    assert.equal((await request('/open', { camera, at }, 'https://example.test')).status, 403);
    assert.equal((await request('/open', { camera, at }, cameraOrigin, 'b'.repeat(48))).status, 403);
    assert.equal((await request('/open', { camera, at, url: 'pipe:' })).status, 400);
    assert.equal((await request('/open', { camera, at: Math.floor(Date.now() / 1000) })).status, 400);
    const opened = await request('/open', { camera, at });
    assert.equal(opened.status, 202);
    const { id } = await opened.json();
    const launch = await launched.promise;
    assert.equal(launch.at, at * 1000);
    assert.equal((await request('/open', { camera, at })).status, 409);
    assert.equal((await request('/stop', { id: '0'.repeat(32) })).status, 404);
    assert.equal(launch.signal.aborted, false);
    assert.equal((await request('/stop', { id })).status, 200);
    assert.equal(launch.signal.aborted, true);
  } finally {
    await broker.stop();
  }
});

test('a recovery time is available only to the authenticated owner of the failed generation', async () => {
  const secret = 'b'.repeat(48);
  const camera = 'device-' + 'c'.repeat(24);
  const at = 1750000000;
  const broker = archiveBroker({
    secret,
    allowedCamera: async () => true,
    async launch() {
      return { reports: [{ status: 'partial-coverage' }], nativeExit: 0, recoveryAt: at + 178 };
    },
  });
  broker.server.listen(0, '127.0.0.1');
  await once(broker.server, 'listening');
  const url = 'http://127.0.0.1:' + broker.server.address().port;
  function request(path, key = secret) {
    return fetch(url + path, {
      method: path === '/open' ? 'POST' : 'GET',
      headers: { Origin: cameraOrigin, 'X-HomeHub-Archive-Pair': key, 'Content-Type': 'application/json' },
      ...(path === '/open' && { body: JSON.stringify({ camera, at }) }),
    });
  }
  try {
    const opened = await request('/open');
    assert.equal(opened.status, 202);
    const { id } = await opened.json();
    assert.deepEqual(await (await request('/status')).json(), { state: 'error', pilot: true });
    assert.deepEqual(await (await request('/status?id=' + id)).json(), {
      state: 'error',
      pilot: true,
      recoveryAt: at + 178,
    });
    assert.deepEqual(await (await request('/status?id=' + '0'.repeat(32))).json(), { state: 'ended', pilot: true });
    assert.equal((await request('/status?id=' + id, 'a'.repeat(48))).status, 403);
  } finally {
    await broker.stop();
  }
});

test('a lost open reply can be cancelled by operation without launching or stopping another reader', async () => {
  const secret = 'c'.repeat(48);
  const camera = 'device-' + 'e'.repeat(24);
  const at = 1750000000;
  const first = '1'.repeat(32),
    second = '2'.repeat(32);
  const cleanup = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let launches = 0;
  const broker = archiveBroker({
    secret,
    allowedCamera: async () => true,
    async launch({ signal }) {
      launches++;
      await once(signal, 'abort');
      stopped.resolve();
      await cleanup.promise;
      return { reports: [], nativeExit: 0 };
    },
  });
  broker.server.listen(0, '127.0.0.1');
  await once(broker.server, 'listening');
  const url = 'http://127.0.0.1:' + broker.server.address().port;
  const post = (path, body) =>
    fetch(url + path, {
      method: 'POST',
      headers: { Origin: cameraOrigin, 'X-HomeHub-Archive-Pair': secret, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post('/stop', { operation: second })).status, 200);
    assert.equal((await post('/open', { camera, at, operation: second })).status, 409);
    assert.equal(launches, 0);

    const request = { camera, at, operation: first };
    const response = await post('/open', request);
    assert.equal(response.status, 202);
    await response.body.cancel(); // The browser loses the reply holding the player ID.
    const retried = await post('/open', request);
    assert.equal(retried.status, 202);
    assert.equal(launches, 1);
    assert.equal((await post('/open', { ...request, at: at + 1 })).status, 409);
    assert.equal((await post('/stop', { operation: second })).status, 200);

    let acknowledged = false;
    const cancellation = post('/stop', { operation: first }).then(reply => {
      acknowledged = true;
      return reply;
    });
    await stopped.promise;
    assert.equal(acknowledged, false);
    cleanup.resolve();
    assert.equal((await cancellation).status, 200);
    assert.equal((await post('/open', request)).status, 409);
    assert.equal(launches, 1);
  } finally {
    cleanup.resolve();
    await broker.stop();
  }
});

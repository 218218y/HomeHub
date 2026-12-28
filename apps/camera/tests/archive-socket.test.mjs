import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { archiveAddress, serveArchiveSocket, socketWindow } from '../archive-socket.mts';
import { archiveSocketFetch } from '../public/archive-socket.js';

const camera = 'a'.repeat(24);
const path = '/api/devices/' + camera + '/archive/1700000000';

/** A camera service that answers every recording with `handle`, and its page. */
async function fixture(t, handle) {
  const server = createServer();
  const peers = new Set();
  server.on('upgrade', (req, socket, head) => {
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
    const recording = archiveAddress(new URL(req.url, 'http://localhost'));
    if (!recording) return socket.destroy();
    void serveArchiveSocket(req, socket, head, req.headers['sec-websocket-key'], recording, async (...args) => {
      await handle(...args);
      return true;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  globalThis.location = new URL(origin + '/cameras/recordings/');
  t.after(async () => {
    delete globalThis.location;
    for (const socket of peers) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return { read: archiveSocketFetch(''), url: new URL(path + '?duration=60&continuous=1', origin), peers };
}

test('a recording read over a socket carries the status, the headers and the exact bytes', async t => {
  const media = randomBytes(5 * 1024 * 1024 + 7);
  const tab = '50f46d38-633f-4a3b-9bf0-360395cccdd6';
  let asked;
  const { read, url } = await fixture(t, async (req, res, address) => {
    asked = [address.pathname + address.search, req.headers['x-camera-capture-tab']];
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Camera-Recording-Source': 'source' });
    for (let at = 0; at < media.length; at += 300000)
      if (!res.write(media.subarray(at, at + 300000))) await once(res, 'drain');
    res.end();
  });
  const response = await read(url, { headers: { 'X-Camera-Capture-Tab': tab } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Camera-Recording-Source'), 'source');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), media);
  assert.deepEqual(asked, [path + '?duration=60&continuous=1', tab]);
});

test('a camera that refuses is answered with its status and its reason', async t => {
  const { read, url } = await fixture(t, (req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end('{"error":"cameraInUse"}');
  });
  const response = await read(url);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'cameraInUse' });
});

test('the camera waits for a player that does not take what was sent', async t => {
  let sent = 0;
  const { read, url } = await fixture(t, async (req, res) => {
    res.writeHead(200, {});
    while (sent < 4 * socketWindow && !res.destroyed) {
      const chunk = Buffer.alloc(64 * 1024);
      const more = res.write(chunk);
      sent += chunk.length;
      if (!more) await once(res, 'drain').catch(() => {});
    }
    res.end();
  });
  const response = await read(url);
  let before;
  do {
    before = sent;
    await delay(150);
  } while (sent !== before);
  assert.ok(sent <= socketWindow + 128 * 1024, 'sent ' + sent);
  let used = 0;
  for await (const chunk of response.body) used += chunk.length;
  assert.equal(used, 4 * socketWindow);
});

test('leaving a recording releases its camera, and a lost service interrupts it', { timeout: 10000 }, async t => {
  const closed = [];
  const { read, url, peers } = await fixture(t, (req, res) => {
    const gone = Promise.withResolvers();
    closed.push(gone.promise);
    res.once('close', gone.resolve);
    res.writeHead(200, {});
    res.write(Buffer.from([1]));
  });
  const abort = new AbortController();
  const left = (await read(url, { signal: abort.signal })).body.getReader();
  assert.deepEqual((await left.read()).value, Uint8Array.of(1));
  abort.abort();
  await assert.rejects(left.read(), { name: 'AbortError' });
  await closed[0];
  await assert.rejects(read(url, { signal: abort.signal }), { name: 'AbortError' });

  const lost = (await read(url)).body.getReader();
  await lost.read();
  for (const socket of peers) socket.destroy();
  await assert.rejects(lost.read(), TypeError);
  await closed[1];
});

test('a socket asks for one recording of one camera and never for a download', () => {
  const address = query => archiveAddress(new URL('http://localhost/stream?mode=read&' + query));
  const recording = 'id=' + camera + '&start=1700000000';
  assert.equal(address(recording + '&view=1').address.href, 'http://localhost' + path + '?view=1');
  for (const query of ['id=' + camera, recording + '&download=1', recording + '&start=2', recording + '&tab=x'])
    assert.equal(address(query), undefined, query);
});

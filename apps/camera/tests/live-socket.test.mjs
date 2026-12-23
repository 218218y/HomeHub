import assert from 'node:assert/strict';
import { Agent, createServer, get } from 'node:http';
import { once } from 'node:events';
import { connect as connectTcp } from 'node:net';
import test from 'node:test';
import { serveLiveSocket } from '../live-socket.mjs';
import { DeviceError, mediaQueueLimit } from '../device-protocol.mts';

async function fixture(t, stream) {
  const peers = new Set();
  const tasks = new Set();
  const server = createServer((req, res) => {
    if (req.url.startsWith('/legacy-live')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.write('live');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, method: req.method }));
  });
  server.on('upgrade', (req, socket, head) => {
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
    const task = serveLiveSocket(
      socket,
      head,
      req.headers['sec-websocket-key'],
      (signal, write) => stream(req, signal, write),
      req.url.includes('mode=archive') ? 60 : 0,
    );
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of peers) socket.destroy();
    server.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), ...tasks]);
  });
  return 'http://127.0.0.1:' + server.address().port;
}
function connect(origin, path = '/stream') {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + path);
  socket.binaryType = 'arraybuffer';
  const messages = [];
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  socket.addEventListener('message', e => {
    messages.push(typeof e.data === 'string' ? JSON.parse(e.data) : new Uint8Array(e.data));
    if (messages.length === 3) ready.resolve(messages);
  });
  socket.addEventListener('close', e => closed.resolve(e));
  socket.addEventListener('error', () => ready.reject(new Error('Socket failed')));
  void ready.promise.catch(() => {});
  return { socket, messages, ready: ready.promise, closed: closed.promise };
}

test(
  'eight direct video sockets leave HTTP control and page requests available, and release independently',
  { timeout: 10000 },
  async t => {
    const active = new Map();
    const released = [];
    const large = Buffer.alloc(70000, 7);
    const origin = await fixture(t, async (req, signal, write) => {
      const id = req.url;
      active.set(id, signal);
      try {
        write('F', Buffer.from('video/mp4; codecs="avc1.640029"'));
        write('M', Buffer.from([1, 2, 3]));
        write('M', large);
        if (!signal.aborted) await once(signal, 'abort');
      } finally {
        active.delete(id);
        released.push(id);
      }
    });
    const connections = Array.from({ length: 8 }, (_, i) => connect(origin, '/stream?id=' + i));
    for (const messages of await Promise.all(connections.map(c => c.ready))) {
      assert.deepEqual(messages[0], { type: 'mse', value: 'video/mp4; codecs="avc1.640029"' });
      assert.deepEqual(messages[1], Uint8Array.of(1, 2, 3));
      assert.deepEqual(messages[2], new Uint8Array(large));
    }
    assert.equal(active.size, 8);
    for (const [path, method] of [
      ['/api/devices/camera/step', 'POST'],
      ['/cameras/recordings/', 'GET'],
      ['/', 'GET'],
    ]) {
      const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(1500) });
      assert.deepEqual(await response.json(), { path, method });
      assert.equal(active.size, 8);
    }
    connections[3].socket.close(1000);
    assert.equal((await connections[3].closed).code, 1000);
    assert.equal(active.size, 7);
    assert.deepEqual(released, ['/stream?id=3']);
    for (const c of connections) c.socket.close();
    await Promise.all(connections.map(c => c.closed));
    assert.equal(active.size, 0);
    assert.equal(released.length, 8);
  },
);

test('a failed direct session sends a bounded error and terminates the socket', { timeout: 5000 }, async t => {
  const origin = await fixture(t, async () => {
    throw new DeviceError('cameraBusy', 409);
  });
  const connection = connect(origin);
  assert.equal((await connection.closed).code, 1011);
  assert.deepEqual(connection.messages, [{ type: 'error', value: 'cameraBusy' }]);
});

test(
  'a held camera stays with a page that answers and is released from one that vanished',
  { timeout: 5000 },
  async t => {
    const held = new Map();
    const origin = await fixture(t, async (req, signal, write) => {
      const released = Promise.withResolvers();
      held.set(req.url, { signal, released: released.promise });
      write('ready');
      if (!signal.aborted) await once(signal, 'abort');
      released.resolve();
    });
    const present = connect(origin, '/stream?mode=archive&page=present');
    const endpoint = new URL(origin);
    // A device that lost its network neither closes the connection nor answers.
    const vanished = connectTcp({ host: endpoint.hostname, port: Number(endpoint.port) });
    t.after(() => vanished.destroy());
    vanished.on('error', () => {});
    await once(vanished, 'connect');
    vanished.write(
      'GET /stream?mode=archive&page=vanished HTTP/1.1\r\nHost: ' +
        endpoint.host +
        '\r\nConnection: Upgrade\r\n' +
        'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    vanished.resume();
    await once(vanished, 'close');
    await held.get('/stream?mode=archive&page=vanished').released;
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(held.get('/stream?mode=archive&page=present').signal.aborted, false);
    assert.deepEqual(present.messages, [{ type: 'ready' }]);
    present.socket.close();
    await held.get('/stream?mode=archive&page=present').released;
  },
);

test(
  'a client that stops reading is released without interrupting a second video socket',
  { timeout: 5000 },
  async t => {
    const cancelled = Promise.withResolvers();
    const peer = Promise.withResolvers();
    const fragment = Buffer.alloc(2 * 1024 * 1024);
    const origin = await fixture(t, async (req, signal, write) => {
      write('F', Buffer.from('video/mp4'));
      if (req.url.endsWith('slow')) {
        let submitted = 0;
        try {
          for (; submitted < 4 * mediaQueueLimit; submitted += fragment.length) write('M', fragment);
        } finally {
          if (!signal.aborted) await once(signal, 'abort');
          cancelled.resolve(submitted);
        }
        return;
      }
      write('M', Buffer.from([1]));
      write('M', Buffer.from([2]));
      peer.resolve(signal);
      if (!signal.aborted) await once(signal, 'abort');
    });
    const stable = connect(origin);
    await stable.ready;
    const endpoint = new URL(origin);
    const slow = connectTcp({ host: endpoint.hostname, port: Number(endpoint.port) });
    t.after(() => slow.destroy());
    slow.on('error', () => {});
    await once(slow, 'connect');
    slow.pause();
    slow.write(
      'GET /stream?slow HTTP/1.1\r\nHost: ' +
        endpoint.host +
        '\r\nConnection: Upgrade\r\n' +
        'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    assert.ok((await cancelled.promise) < 4 * mediaQueueLimit);
    assert.equal((await peer.promise).aborted, false);
    assert.equal(stable.socket.readyState, WebSocket.OPEN);
    stable.socket.close();
    await stable.closed;
  },
);

test(
  'the receive-only stream rejects application commands on the socket and cancels the session',
  { timeout: 5000 },
  async t => {
    const released = Promise.withResolvers();
    const origin = await fixture(t, async (_, signal, write) => {
      write('F', Buffer.from('video/mp4'));
      if (!signal.aborted) await once(signal, 'abort');
      released.resolve();
    });
    const connection = connect(origin);
    await new Promise(resolve => connection.socket.addEventListener('open', resolve, { once: true }));
    connection.socket.send('{"operation":"step"}');
    assert.equal((await connection.closed).code, 1002);
    await released.promise;
  },
);

test(
  'a six-slot HTTP pool stalls behind legacy video responses but stays free with direct sockets',
  { timeout: 10000 },
  async t => {
    const origin = await fixture(t, async (_, signal, write) => {
      write('F', Buffer.from('video/mp4'));
      write('M', Buffer.from([1]));
      write('M', Buffer.from([2]));
      if (!signal.aborted) await once(signal, 'abort');
    });
    const agent = new Agent({ keepAlive: true, maxSockets: 6 });
    t.after(() => agent.destroy());
    const legacy = Array.from({ length: 6 }, (_, i) => {
      const ready = Promise.withResolvers();
      const req = get(origin + '/legacy-live?id=' + i, { agent }, res => {
        res.on('error', () => {});
        res.resume();
        ready.resolve();
      });
      req.on('error', ready.reject);
      return { req, ready: ready.promise };
    });
    await Promise.all(legacy.map(item => item.ready));
    function control() {
      const done = Promise.withResolvers();
      const req = get(origin + '/control', { agent }, res => {
        res.resume();
        res.on('end', () => done.resolve(res.statusCode));
        res.on('error', done.reject);
      });
      req.on('error', done.reject);
      return done.promise;
    }
    const blocked = control();
    assert.equal(Object.values(agent.requests).flat().length, 1);
    for (const item of legacy) item.req.destroy();
    assert.equal(await blocked, 200);
    const connections = Array.from({ length: 8 }, (_, i) => connect(origin, '/stream?id=' + i));
    await Promise.all(connections.map(connection => connection.ready));
    assert.equal(await control(), 200);
    assert.equal(Object.values(agent.requests).flat().length, 0);
    for (const connection of connections) connection.socket.close(1000);
    await Promise.all(connections.map(connection => connection.closed));
  },
);

test(
  'live reconfiguration keeps the same socket and preserves format/init/keyframe order',
  { timeout: 5000 },
  async t => {
    const origin = await fixture(t, async (_, signal, write) => {
      write('F', Buffer.from('video/mp4; codecs="avc1.42000B"'));
      write('M', Buffer.from([1]));
      write('M', Buffer.from([2]));
      write('Q', Buffer.from('video/mp4; codecs="avc1.42000D"'));
      write('M', Buffer.from([3]));
      write('M', Buffer.from([4]));
    });
    const c = connect(origin);
    assert.equal((await c.closed).code, 1000);
    assert.deepEqual(c.messages, [
      { type: 'mse', value: 'video/mp4; codecs="avc1.42000B"' },
      Uint8Array.of(1),
      Uint8Array.of(2),
      { type: 'mse-reconfigure', value: 'video/mp4; codecs="avc1.42000D"' },
      Uint8Array.of(3),
      Uint8Array.of(4),
    ]);
  },
);

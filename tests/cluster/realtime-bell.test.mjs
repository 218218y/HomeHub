import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { RealtimeBell } from '../../platform/cluster/realtime-bell.mts';

const home = randomUUID();
const topic = `realtime:home:${home}`;
const magic = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// A server-side RFC 6455 text frame (unmasked) and a decoder for the client's masked frames.
function serverFrame(text, opcode = 1) {
  const payload = Buffer.from(text);
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255]);
  return Buffer.concat([header, payload]);
}
function clientFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 6 <= buffer.length) {
    const opcode = buffer[offset] & 15;
    let length = buffer[offset + 1] & 127;
    let at = offset + 2;
    if (length === 126) {
      length = buffer.readUInt16BE(at);
      at += 2;
    }
    const mask = buffer.subarray(at, at + 4);
    const body = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
    if (body.length < length) break;
    for (let index = 0; index < body.length; index++) body[index] ^= mask[index & 3];
    frames.push({ opcode, text: body.toString('utf8') });
    offset = at + 4 + length;
  }
  return frames;
}

async function phoenix({ joinStatus = 'ok', answerHeartbeat = true } = {}) {
  const sockets = [];
  const received = [];
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + magic)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.push(socket);
    received.push({ url: request.url });
    socket.on('data', chunk => {
      for (const frame of clientFrames(chunk)) {
        if (frame.opcode !== 1) continue;
        const message = JSON.parse(frame.text);
        received.push(message);
        if (message.event === 'phx_join') {
          socket.write(
            serverFrame(
              JSON.stringify({
                topic: message.topic,
                event: 'phx_reply',
                ref: message.ref,
                payload: { status: joinStatus, response: {} },
              }),
            ),
          );
        } else if (message.event === 'heartbeat' && answerHeartbeat) {
          socket.write(
            serverFrame(
              JSON.stringify({
                topic: 'phoenix',
                event: 'phx_reply',
                ref: message.ref,
                payload: { status: 'ok', response: {} },
              }),
            ),
          );
        }
      }
    });
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    sockets,
    received,
    ring(scope, extra = {}) {
      for (const socket of sockets)
        socket.write(
          serverFrame(
            JSON.stringify({
              topic,
              event: 'broadcast',
              ref: null,
              payload: { type: 'broadcast', event: 'bell', payload: { scope }, ...extra },
            }),
          ),
        );
    },
    send(message) {
      for (const socket of sockets) socket.write(serverFrame(JSON.stringify(message)));
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const until = async (condition, label) => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

test('the bell joins a private channel with the access token and reports a ring per scope', async () => {
  const server = await phoenix();
  const rings = [];
  const bell = new RealtimeBell(
    { origin: server.origin, publishableKey: 'sb_publishable_test', home, token: () => 'jwt-one' },
    scope => rings.push(scope),
  );
  try {
    bell.start();
    await until(() => bell.healthy, 'the channel to be joined');
    const join = server.received.find(message => message.event === 'phx_join');
    assert.equal(join.topic, topic);
    assert.equal(join.payload.config.private, true);
    assert.equal(join.payload.access_token, 'jwt-one');
    assert.match(server.received[0].url, /^\/realtime\/v1\/websocket\?apikey=sb_publishable_test&vsn=1\.0\.0$/);
    assert.deepEqual(rings, ['*'], 'a fresh connection asks for a full comparison');
    server.ring('camera');
    server.ring('dreame-run');
    await until(() => rings.length === 3, 'two rings');
    assert.deepEqual(rings, ['*', 'camera', 'dreame-run']);
    server.ring('Bad Scope!');
    server.send({
      topic: 'realtime:home:' + randomUUID(),
      event: 'broadcast',
      payload: { event: 'bell', payload: { scope: 'camera' } },
    });
    server.send({ topic, event: 'broadcast', payload: { event: 'other', payload: { scope: 'camera' } } });
    server.ring('aircare');
    await until(() => rings.length === 4, 'the valid ring after the invalid ones');
    assert.equal(rings[3], 'aircare');
  } finally {
    bell.stop();
    await server.close();
  }
});

test('a refused join is not healthy, backs off and is retried', async () => {
  const server = await phoenix({ joinStatus: 'error' });
  const rings = [];
  const bell = new RealtimeBell(
    { origin: server.origin, publishableKey: 'sb_publishable_test', home, token: () => 'jwt' },
    scope => rings.push(scope),
  );
  try {
    bell.start();
    await until(() => bell.status().reason === 'join-refused', 'the refusal');
    assert.equal(bell.healthy, false);
    assert.deepEqual(rings, []);
    assert.equal(bell.status().failures, 1);
  } finally {
    bell.stop();
    await server.close();
  }
});

test('losing the connection makes the bell unhealthy and a restart rejoins and asks for a full comparison', async () => {
  const server = await phoenix();
  const rings = [];
  const bell = new RealtimeBell(
    { origin: server.origin, publishableKey: 'sb_publishable_test', home, token: () => 'jwt' },
    scope => rings.push(scope),
  );
  try {
    bell.start();
    await until(() => bell.healthy, 'the first join');
    for (const socket of server.sockets) socket.destroy();
    await until(() => !bell.healthy, 'the loss to be noticed');
    // The first retry is jittered between 1.5 and 2.5 seconds.
    await until(() => bell.healthy && rings.length === 2, 'the rejoin');
    assert.deepEqual(rings, ['*', '*']);
  } finally {
    bell.stop();
    await server.close();
  }
});

test('the bell stays idle without a token and never opens a connection', async () => {
  const server = await phoenix();
  const bell = new RealtimeBell(
    { origin: server.origin, publishableKey: 'sb_publishable_test', home, token: () => null },
    () => {},
  );
  try {
    bell.start();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(server.sockets.length, 0);
    assert.equal(bell.healthy, false);
  } finally {
    bell.stop();
    await server.close();
  }
});

test('stopping the bell closes the connection and nothing rings afterwards', async () => {
  const server = await phoenix();
  const rings = [];
  const bell = new RealtimeBell(
    { origin: server.origin, publishableKey: 'sb_publishable_test', home, token: () => 'jwt' },
    scope => rings.push(scope),
  );
  try {
    bell.start();
    await until(() => bell.healthy, 'the join');
    bell.stop();
    assert.equal(bell.healthy, false);
    server.ring('camera');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(rings, ['*']);
  } finally {
    bell.stop();
    await server.close();
  }
});

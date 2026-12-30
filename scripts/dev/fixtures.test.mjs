import test from 'node:test';
import assert from 'node:assert/strict';
import { components, describeComponents, parseStartArgs, registry, selectComponents } from './config.mts';
import { createFixtures } from './fixtures.mts';
import { frame } from './events.mts';
const request = (api, method, path, body) => api.handle(method, new URL(path, 'http://127.0.0.1'), body);
test('DEV ports do not overlap production and selections include the hub', () => {
  assert.equal(new Set(Object.values(components).map(c => c.port)).size, 7);
  for (const c of Object.values(components)) assert.ok(!Object.values(registry.ports).includes(c.port));
  assert.deepEqual(selectComponents(['aircare,camera', 'camera']), ['hub', 'aircare', 'camera']);
  assert.equal(selectComponents([]).length, 7);
  assert.throws(() => selectComponents(['platform']));
});
test('DEV rejects installed overrides, reserved broker and unimplemented modes', () => {
  assert.throws(() => describeComponents(undefined, { installedPorts: { aircare: components.hub.port } }), /overlaps/);
  assert.throws(() => describeComponents(undefined, { offset: 40945 - components.hub.port }), /40945/);
  assert.equal(describeComponents(undefined, { offset: 500 }).hub.port, components.hub.port + 500);
  assert.throws(() => parseStartArgs(['--mode', 'live']), /Available DEV modes/);
  assert.throws(() => parseStartArgs(['--port-offset']), /integer/);
  assert.throws(() => parseStartArgs(['camera', '--mode', 'sandbox']), /supports Lighting/);
  assert.deepEqual(parseStartArgs(['lighting', '--mode', 'sandbox']).selected, ['hub', 'lighting']);
});
test('AirCare controls update the demo, without sharing data between sessions', () => {
  const a = createFixtures('aircare'),
    b = createFixtures('aircare');
  const devices = request(a, 'GET', '/api/devices').body.devices;
  assert.equal(devices.length, 2);
  const id = devices[0].id;
  assert.equal(
    request(a, 'POST', `/api/devices/${id}/command`, { field: 'favoriteLevel', value: 7 }).body.outcome.state,
    'verified',
  );
  assert.equal(request(a, 'GET', '/api/devices').body.devices[0].values.favoriteLevel, 7);
  assert.equal(request(b, 'GET', '/api/devices').body.devices[0].values.favoriteLevel, 4);
  assert.equal(request(a, 'POST', '/api/xiaomi', { region: 'cn' }).status, 403);
  assert.equal(request(a, 'POST', `/api/devices/${id}/command`, { field: 'unknown', value: 7 }).status, 404);
  assert.equal(request(a, 'GET', `/api/devices/${id}/history`).body.samples.length, 15);
});
test('Lighting, climate, and Switcher update their event snapshots', () => {
  const l = createFixtures('lighting');
  assert.equal(request(l, 'PATCH', '/api/lighting/devices/demo-lamp/state', { main_brightness: 53 }).status, 200);
  assert.equal(l.eventSnapshot().state.main_brightness, 53);
  const c = createFixtures('climate');
  assert.equal(request(c, 'PATCH', '/api/devices/demo-climate/state', { temperature: 23 }).body.status, 'verified');
  assert.equal(c.eventSnapshot().devices[0].state.temperature, 23);
  assert.equal(request(c, 'PATCH', '/api/devices/demo-climate/timer', { minutes: 45 }).body.status, 'verified');
  assert.ok(c.eventSnapshot().devices[0].off_at > Date.now() / 1000 + 44 * 60);
  assert.equal(request(c, 'PUT', '/api/timers', { minutes: [60, 20] }).status, 200);
  assert.deepEqual(c.eventSnapshot().timers, [20, 60]);
  const s = createFixtures('switcher');
  const id = s.eventSnapshot().devices[0].id;
  assert.equal(request(s, 'POST', `/api/devices/${id}/power`, { on: true }).status, 200);
  assert.equal(s.eventSnapshot().devices[0].state, 'on');
});
test('Hub only exposes mock status and blocks real management; Dreame cannot log in', () => {
  const h = createFixtures('hub', ['hub', 'aircare']);
  const apps = request(h, 'GET', '/api/v1/system/status').body.apps;
  assert.equal(apps.find(a => a.id === 'aircare').status, 'ready');
  assert.equal(apps.find(a => a.id === 'camera').status, 'stopped');
  assert.equal(request(h, 'POST', '/api/v1/system/apps/aircare/stop').status, 403);
  assert.equal(request(createFixtures('dreame'), 'POST', '/api/v1/login', { password: 'test' }).status, 404);
  assert.equal(request(createFixtures('camera'), 'GET', '/stream').status, 404);
});
test('WebSocket frames encode short and extended lengths', () => {
  assert.deepEqual([...frame('hi')], [129, 2, 104, 105]);
  assert.equal(frame('x'.repeat(126)).readUInt16BE(2), 126);
  assert.equal(frame('x'.repeat(65536)).readBigUInt64BE(2), 65536n);
});

test('event transport delivers SSE snapshots and rejects a foreign WebSocket origin', async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { connect } = await import('node:net');
  const { eventTransport } = await import('./events.mts');
  let events;
  const http = createServer((req, res) => events.sse(req, res));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const port = http.address().port,
    origin = `http://127.0.0.1:${port}`;
  const fixture = createFixtures('lighting');
  events = eventTransport(http, { id: 'lighting', port, origin }, fixture.eventSnapshot);
  t.after(() => {
    events.close();
    http.closeAllConnections();
    http.close();
  });
  const abort = new AbortController();
  const res = await fetch(origin, { signal: abort.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.match(Buffer.from(first.value).toString(), /demo-lamp/);
  abort.abort();
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(
    `GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://foreign.invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
  );
  const [data] = await once(socket, 'data');
  assert.match(data.toString(), /403 Forbidden/);
  socket.destroy();
  const allowed = connect(port, '127.0.0.1');
  await once(allowed, 'connect');
  allowed.write(
    `GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
  );
  const [handshake] = await once(allowed, 'data');
  assert.match(handshake.toString(), /101 Switching Protocols/);
  allowed.destroy();
});

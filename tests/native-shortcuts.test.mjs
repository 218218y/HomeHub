import assert from 'node:assert/strict';
import { createCameraGroups } from '../hub/frontend/camera-shortcut-groups.ts';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { commandPlan, commandVerified, decodeCard, readPath } from '../hub/frontend/native-shortcut-contract.mts';
import { climateTone } from '../shared/ui/react/climate-mode.mts';
import {
  decodeDreameShortcut,
  decodeDreameShortcutReceipt,
  dreameCommandBody,
  dreameSessionPath,
  dreameShortcutActions,
  readDreameIntent,
} from '../hub/frontend/dreame-shortcut-contract.mts';
import { cameraShortcutStreams, handleShortcut } from '../hub/shortcut-http.mts';
import {
  cameraStreamAllowed,
  decodeCameraShortcut,
  projectCameraShortcut,
} from '../hub/frontend/camera-shortcut-contract.mts';
import { createFixtures, dreameShortcutFixtureId } from '../scripts/dev/fixtures.mts';
import { request as requestShortcut } from '../hub/frontend/shortcut-request.mts';
import { refusedRequest, pageRole } from '../shared/ui/react/device-client.ts';
import { appPolicy } from '../platform/gateway-policy.mts';

const lamp = { app: 'lighting', id: 'demo-lamp' };
const air = { app: 'aircare', id: '01234567' };
const climate = { app: 'climate', id: 'demo-climate' };
const sw = { app: 'switcher', id: 'switch_1' };

test('shortcut writes respect gateway policy, distinguish uncertain replies and never renew a session', async t => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  async function write(reply, gateway = true) {
    let sends = 0;
    globalThis.fetch = async (path, options) => {
      sends++;
      assert.equal(options.method, 'POST');
      assert.equal(path, gateway ? '/apps/aircare/api/devices/01234567/command' : '/api/v1/shortcuts/aircare/01234567');
      if (reply instanceof Error) throw reply;
      return reply;
    };
    const error = await requestShortcut(air, gateway, AbortSignal.timeout(3000), { field: 'power', value: false }).then(
      () => assert.fail('unexpected command success'),
      reason => reason,
    );
    assert.equal(sends, 1);
    assert.notEqual(error.name, 'AssertionError');
    return error;
  }
  for (const reply of [
    Response.json({}, { status: 401 }),
    Response.json({ error: 'foreign' }, { status: 403 }),
    new Response('{', { status: 403, headers: { 'Content-Type': 'application/json' } }),
    new Response('<html/>'),
    new DOMException('timed out', 'TimeoutError'),
  ]) {
    assert.equal(refusedRequest(await write(reply)), false);
  }
  assert.equal(refusedRequest(await write(Response.json({ reason: 'viewOnly' }, { status: 403 }), false)), false);
  assert.equal(
    refusedRequest(await write(new Response(null, { status: 409, headers: { 'X-HomeHub-Dispatch': 'none' } }), false)),
    true,
  );
  const home = await write(Response.json({ reason: 'homeOnly' }, { status: 403 }));
  assert.equal(refusedRequest(home), true);
  assert.match(home.message, /במחשב שבבית/);
  assert.equal(pageRole(), 'control');
  const view = await write(Response.json({ reason: 'viewOnly' }, { status: 403 }));
  assert.equal(refusedRequest(view), true);
  assert.match(view.message, /לצפייה בלבד/);
  assert.equal(pageRole(), 'view');
});

test('native shortcuts project exact enrolled identities and preserve control capabilities', () => {
  const data = {
    name: 'Lamp',
    device: { id: lamp.id },
    online: true,
    pending: false,
    state: { main_power: true, main_brightness: 53, ambient_power: false, ambient_brightness: 21 },
  };
  const card = decodeCard(lamp, data);
  assert.deepEqual(
    card.ranges.map(x => [x.field, x.value]),
    [['main_brightness', 53]],
  );
  assert.deepEqual(
    card.controls.map(x => [x.field, x.value]),
    [
      ['main_power', false],
      ['ambient_power', true],
    ],
  );
  assert.equal(decodeCard({ ...lamp, id: 'different' }, data), null);
  assert.throws(() => decodeCard(lamp, { ...data, pending: 'false' }));
  assert.throws(() => decodeCard(lamp, { ...data, state: { main_power: 'true' } }));
  const a = {
    id: air.id,
    name: 'Air',
    availability: 'online',
    values: { power: true, mode: 1, pm25: 12 },
    controls: ['mode'],
  };
  const projected = decodeCard(air, { devices: [a] });
  assert.equal(projected.controls.length, 4);
  const measured = {
    ...a,
    values: { ...a.values, temperature: 22.799999237060547, humidity: 47, filterRemaining: 81 },
  };
  assert.deepEqual(decodeCard(air, { devices: [measured] }).details, ['22.8°C', '47% לחות', '81% מסנן']);
  measured.values.power = false;
  assert.deepEqual(decodeCard(air, { devices: [measured] }).details, ['כבוי', '22.8°C', '47% לחות', '81% מסנן']);
  assert.equal(decodeCard(air, { devices: [measured] }).active, false);
  assert.equal(projected.controls.filter(x => x.selected).length, 1);
  assert.equal(decodeCard(air, { devices: [{ ...a, availability: 'stale' }] }).online, false);
  assert.throws(() => decodeCard(air, { devices: [a, a] }));
  const s = {
    id: sw.id,
    name: 'Switch',
    alias: '',
    online: true,
    busy: false,
    auth_required: true,
    power: true,
    state: 'off',
  };
  assert.equal(decodeCard(sw, { devices: [s] }).controls.length, 0);
  assert.equal(decodeCard(sw, { devices: [{ ...s, auth_required: false }] }).controls[0].value, true);
  const c = {
    id: climate.id,
    name: 'AC',
    online: true,
    capabilities: ['power', 'temperature'],
    state: { power: 1, temperature: 24 },
  };
  assert.deepEqual(
    decodeCard(climate, { devices: [c] }).controls.map(x => x.value),
    [0, 23, 25],
  );
  assert.equal(decodeCard(climate, { devices: [{ ...c, state: { ...c.state, fahrenheit: 1 } }] }).controls.length, 1);
  const cooling = { ...c, area: 'סלון', state: { ...c.state, mode: 1, fan: 0, room: 26.04 } };
  assert.deepEqual(decodeCard(climate, { devices: [cooling] }).details, ['קירור', 'מפוח אוטומטי', 'בחדר 26°', 'סלון']);
  const tone = device => {
    const card = decodeCard(climate, { devices: [device] });
    return climateTone(card.online, card.active, card.mode);
  };
  const modes = [0, 1, 2, 3, 4, 9].map(mode => tone({ ...c, state: { power: 1, mode } }));
  assert.deepEqual(modes, ['auto', 'cool', 'dry', 'fan', 'heat', 'auto']);
  assert.equal(tone({ ...c, state: { power: 0, mode: 4 } }), 'off');
  assert.equal(tone({ ...c, state: { mode: 4 } }), 'unknown');
  assert.equal(tone({ ...cooling, online: false }), 'offline');
  cooling.state.power = 0;
  assert.deepEqual(decodeCard(climate, { devices: [cooling] }).details, ['כבוי', 'בחדר 26°', 'סלון']);
});

test('native shortcut routes use existing gateway permissions and accept only explicit typed commands', () => {
  const cases = [
    [lamp, { field: 'ambient_brightness', value: 47 }],
    [air, { field: 'mode', value: 3 }],
    [sw, { field: 'power', value: true }],
    [climate, { field: 'temperature', value: 24 }],
  ];
  for (const [target, action] of cases) {
    const account = { apps: [target.app], role: 'control' };
    const { path, method } = commandPlan(target, action);
    assert.ok(appPolicy(`/apps/${target.app}${path}`, method, account));
    assert.equal(appPolicy(`/apps/${target.app}${path}`, method, { ...account, role: 'view' }), null);
    assert.ok(appPolicy(`/apps/${target.app}${readPath(target).split('?')[0]}`, 'GET', { ...account, role: 'view' }));
    assert.equal(appPolicy(`/apps/${target.app}${path}`, method, { apps: [], role: 'control' }), null);
  }
  for (const [target, action] of [
    [lamp, { field: 'main_power', value: 1 }],
    [lamp, { field: 'main_brightness', value: 0 }],
    [air, { field: 'mode', value: 4 }],
    [sw, { field: 'power', value: true, minutes: 10 }],
    [
      { ...sw, id: '../x' },
      { field: 'power', value: true },
    ],
  ])
    assert.throws(() => commandPlan(target, action));
  assert.equal(commandVerified({ outcome: { state: 'uncertain', code: 'lost', retryable: false } }), false);
  assert.equal(commandVerified({ status: 'verified' }), true);
  assert.throws(() => commandVerified({ outcome: { state: 'verified', code: 'ok', retryable: true } }));
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}
const json = (res, code, value) =>
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));

test('Camera shortcut uses canonical inventory, capability and power observations', () => {
  const id = 'a'.repeat(24),
    peer = 'b'.repeat(24),
    layoutId = 'device-' + 'c'.repeat(24),
    revision = 'd'.repeat(24);
  const row = {
    id,
    layoutId,
    name: 'Entrance_camera',
    membership: ['go2rtc', 'xiaomi'],
    go2rtcAvailable: true,
    features: {
      direct: true,
      group: 'paired',
      sharedLive: true,
      move: true,
      talk: true,
      liveRecording: true,
      recordings: true,
      liveQuality: true,
      power: true,
    },
  };
  const input = { cameras: [row], inventoryAvailable: true, go2rtcAvailable: true, revision };
  const ready = projectCameraShortcut(layoutId, input);
  assert.equal(ready.name, 'Entrance camera');
  assert.equal(ready.revision, revision);
  assert.equal(ready.group, 'paired');
  assert.equal(ready.talk && ready.liveRecording && ready.recordings && ready.powerControl, true);
  assert.deepEqual(decodeCameraShortcut(layoutId, { camera: JSON.parse(JSON.stringify(ready)) }), ready);
  assert.throws(() => projectCameraShortcut(layoutId, { ...input, cameras: [row, { ...row, id: peer }] }));
  assert.throws(() =>
    projectCameraShortcut(layoutId, {
      ...input,
      cameras: [row, { id: peer, name: 'Peer', features: { move: 'true' } }],
    }),
  );
  assert.throws(() => decodeCameraShortcut(layoutId, { camera: { ...ready, direct: false } }));
  const pending = projectCameraShortcut(layoutId, {
    ...input,
    cameras: [row, { id: peer, name: 'Other lens', features: { group: 'paired', powerPending: true } }],
  });
  assert.equal(pending.power, 'pending');
  assert.equal(cameraStreamAllowed(pending, { mode: 'go2rtc', tab: 'fixture' }), false);
  const stale = projectCameraShortcut(layoutId, {
    ...input,
    inventoryAvailable: false,
    go2rtcAvailable: false,
    sources: { go2rtc: 'unavailable', xiaomi: 'stale' },
  });
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.move || stale.talk || stale.liveRecording, false);
  const legacy = projectCameraShortcut(layoutId, {
    ...input,
    inventoryAvailable: false,
    sources: { go2rtc: 'fresh', xiaomi: 'unavailable' },
  });
  assert.equal(legacy.power, 'allowed');
  assert.equal(cameraStreamAllowed(legacy, { mode: 'go2rtc', tab: 'fixture' }), true);
});

test(
  'Camera shortcut resolves the selected layout and fences playback and movement by the current camera identity',
  { timeout: 10000 },
  async t => {
    const layout = 'device-' + '0'.repeat(24);
    const selected = '1'.repeat(24),
      replacement = '2'.repeat(24);
    const tab = 'ae80c8c3-1510-4e17-a75d-dad4da1998df';
    const owner = 'a7b13aec-dc9c-4e39-a369-5bd683d2a6ac';
    const query = 'tab=' + tab + '&mode=xiaomi&view=' + owner + '&camera=' + selected;
    const commands = [],
      upgrades = [];
    const closed = Promise.withResolvers();
    let lens = selected,
      native = true,
      pending = false;
    const upstream = createServer(async (req, res) => {
      if (req.url === '/api/cameras?homeShortcut=' + layout)
        return json(res, 200, {
          inventoryAvailable: native,
          go2rtcAvailable: true,
          cameras: [
            {
              id: lens,
              name: 'Camera fixture',
              layoutId: layout,
              go2rtcAvailable: true,
              features: { direct: true, move: true, liveQuality: true, powerPending: pending },
            },
          ],
        });
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.origin, 'http://127.0.0.1:' + upstream.address().port);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      commands.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)), action: req.headers['x-camera-action'] });
      return json(res, 200, { sent: true });
    });
    upstream.on('upgrade', (req, socket) => {
      socket.once('close', closed.resolve);
      socket.once('end', () => socket.destroy());
      assert.equal(req.headers.origin, 'http://127.0.0.1:' + upstream.address().port);
      upgrades.push(req.url);
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      );
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    t.after(() => {
      upstream.closeAllConnections();
      upstream.close();
    });
    const ports = { camera: upstream.address().port };
    const hub = createServer((req, res) => handleShortcut(req, res, new URL(req.url, origin), origin, ports, json));
    hub.listen(0, '127.0.0.1');
    await once(hub, 'listening');
    t.after(() => {
      hub.closeAllConnections();
      hub.close();
    });
    const port = hub.address().port,
      origin = 'http://127.0.0.1:' + port;
    hub.on('upgrade', cameraShortcutStreams(origin, ports.camera));
    const path = '/api/v1/shortcuts/camera/' + layout;
    const endpoint = origin + path;
    const headers = { 'X-HomeHub-Client': 'shortcut' };
    const dispatch = data =>
      fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: selected, owner, ...data }),
      });
    const move = () => dispatch({ kind: 'step', direction: 'up' });
    const quality = () => dispatch({ kind: 'quality', tab, quality: 'high' });
    async function upgrade(search = query, source = origin) {
      const socket = connect(port, '127.0.0.1');
      try {
        socket.write(
          `GET ${path}/stream?${search} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${source}\r\n` +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
        );
        let response = '';
        for await (const chunk of socket) {
          response += chunk.toString();
          if (response.includes('\r\n\r\n')) break;
        }
        return Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1]);
      } finally {
        socket.destroy();
      }
    }
    assert.equal((await fetch(endpoint, { headers }).then(res => res.json())).camera.id, selected);
    assert.equal(await upgrade(query, 'http://foreign.invalid'), 403);
    assert.equal(await upgrade(query + '&control=bad'), 400);
    assert.equal(await upgrade(query + '&tab=' + tab), 400);
    assert.equal((await dispatch({ kind: 'power', on: false })).status, 400);
    pending = true;
    assert.equal((await fetch(endpoint, { headers }).then(res => res.json())).camera.power, 'pending');
    assert.equal(await upgrade(), 409);
    assert.equal((await move()).status, 409);
    pending = false;
    native = false;
    assert.equal(await upgrade(), 409);
    assert.equal((await move()).status, 409);
    native = true;
    lens = replacement;
    assert.equal(await upgrade(), 409);
    assert.equal((await move()).status, 409);
    assert.deepEqual(upgrades, []);
    assert.equal((await quality()).status, 409);
    assert.deepEqual(commands, []);
    lens = selected;
    assert.equal(await upgrade(), 101);
    await closed.promise;
    assert.deepEqual(upgrades, [`/stream?tab=${tab}&id=${selected}&engine=xiaomi&view=${owner}`]);
    assert.deepEqual(await (await move()).json(), { sent: true });
    assert.deepEqual(await (await quality()).json(), { sent: true });
    assert.deepEqual(commands, [
      { path: `/api/devices/${selected}/step?view=${owner}`, body: { direction: 'up' }, action: 'step' },
      { path: `/api/devices/${selected}/quality`, body: { view: owner, tab, quality: 'high' }, action: 'quality' },
    ]);
  },
);

test(
  'Camera shortcut relays scoped power, talk, recording tickets and archive streaming',
  { timeout: 15000 },
  async t => {
    const id = 'a'.repeat(24),
      layout = 'device-' + 'b'.repeat(24);
    const view = randomUUID(),
      tab = randomUUID(),
      lease = randomUUID(),
      generation = randomUUID(),
      ticket = randomUUID();
    const group = 'fixture-group',
      verifiedAt = new Date().toISOString();
    const calls = [];
    let on = true,
      powerReplyLost = false,
      boundId = id,
      stale = false,
      talkPCMA = false,
      move = true;
    const port = await listen(t, async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/cameras')
        return json(res, 200, {
          inventoryAvailable: !stale,
          go2rtcAvailable: false,
          cameras: [
            {
              id: boundId,
              name: 'Fixture',
              layoutId: layout,
              features: {
                group,
                direct: true,
                power: true,
                talk: true,
                talkPCMA,
                recordings: true,
                liveRecording: true,
                move,
                eventMetadata: true,
                catalogWarmup: true,
              },
            },
          ],
        });
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null;
      calls.push({ path: url.pathname, body, action: req.headers['x-camera-action'] });
      if (url.pathname.endsWith('/power')) {
        if (req.method === 'POST') {
          assert.equal(body.expected, on);
          on = body.on;
          if (powerReplyLost) return res.destroy();
        }
        return json(res, 200, { on, verifiedAt });
      }
      if (url.pathname.endsWith('/talk')) return json(res, 200, { accepted: true });
      if (url.pathname.endsWith('/ticket')) return json(res, 200, { ticket });
      if (url.pathname.endsWith('/download/' + ticket)) {
        return res
          .writeHead(200, {
            'Content-Type': 'video/mp4',
            'Content-Length': 3,
            'Content-Disposition': 'attachment; filename="fixture.mp4"',
          })
          .end('mp4');
      }
      if (url.pathname.includes('/live-recordings/')) return json(res, 200, { id: body.id, state: 'recording' });
      if (url.pathname.endsWith('/session')) {
        assert.deepEqual(
          [...url.searchParams],
          [
            ['view', view],
            ['mode', 'archive'],
          ],
        );
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.flushHeaders();
        return;
      }
      if (url.pathname.endsWith('/archive')) {
        assert.equal(url.searchParams.get('camera'), null);
        return json(res, 200, { date: url.searchParams.get('date'), days: [], clips: [] });
      }
      if (url.pathname.endsWith('/events')) return json(res, 200, { query: url.search, events: [] });
      if (url.pathname.endsWith('/catalog-warmup')) return json(res, 200, { status: 'fresh', retryInMs: 300000 });
      if (url.pathname.endsWith('/angles')) return json(res, 200, { angles: [] });
      if (url.pathname.endsWith('/angle')) return json(res, 200, { moved: url.searchParams.get('view') === view });
      if (/\/(?:event-image|angles\/[a-f0-9]{24})$/.test(url.pathname)) {
        return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('picture' + url.search);
      }
      assert.equal(url.pathname, '/api/devices/' + id + '/archive/1760000000');
      return res
        .writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Camera-Video-Type': 'video/mp4',
          'X-Camera-Start-Offset': '4',
        })
        .end('window');
    });
    let origin;
    const relay = await listen(t, (req, res) =>
      handleShortcut(req, res, new URL(req.url, origin), origin, { camera: port }, json),
    );
    origin = 'http://127.0.0.1:' + relay;
    const endpoint = origin + '/api/v1/shortcuts/camera/' + layout;
    const header = { 'X-HomeHub-Client': 'shortcut' };
    const post = (path, value, source = origin) =>
      fetch(endpoint + path, {
        method: 'POST',
        headers: { ...header, Origin: source, 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      });
    const power = { id, group, kind: 'read' };
    const change = { ...power, kind: 'change', on: false, expected: true };
    assert.equal((await post('/power', power, 'https://other.invalid')).status, 403);
    assert.equal((await post('/power', { ...change, group: 'other' })).status, 409);
    stale = true;
    assert.equal((await post('/power', change)).status, 409);
    stale = false;
    assert.deepEqual(await (await post('/power', power)).json(), { on: true, verifiedAt });
    powerReplyLost = true;
    assert.equal((await post('/power', change)).status, 503);
    assert.deepEqual(await (await post('/power', power)).json(), { on: false, verifiedAt });
    assert.equal(calls.filter(call => call.action === 'power').length, 1);
    on = true;
    const talk = { id, action: 'start', view, lease, generation: 1 };
    assert.equal((await post('/talk', { ...talk, action: 'frames', packets: ['+AE='] })).status, 410);
    assert.equal((await post('/talk', { ...talk, probe: true })).status, 400);
    assert.equal((await post('/talk', talk)).status, 200);
    assert.equal((await post('/talk', { ...talk, action: 'frames', packets: ['+AE='] })).status, 200);
    boundId = 'c'.repeat(24);
    assert.equal((await post('/talk', { ...talk, action: 'stop' })).status, 200);
    assert.equal((await post('/talk', { ...talk, action: 'stop' })).status, 200);
    assert.equal(calls.filter(call => call.body?.action === 'stop').length, 1);
    assert.equal((await post('/talk', { ...talk, action: 'frames', packets: ['+AE='] })).status, 410);

    boundId = id;
    talkPCMA = true;
    const state = await fetch(endpoint, { headers: header }).then(response => response.json());
    assert.equal(state.camera.talkPCMA, true);
    // A stop whose start never arrived is still confirmed, and fences that start.
    const overtaken = { ...talk, lease: randomUUID(), generation: 9 };
    assert.equal((await post('/talk', { ...overtaken, action: 'stop' })).status, 200);
    assert.equal((await post('/talk', { ...overtaken, codec: 'pcma' })).status, 429);
    const nextTalk = { ...talk, lease: randomUUID(), generation: 2 };
    assert.equal((await post('/talk', { ...nextTalk, codec: 'pcma' })).status, 200);
    assert.equal(calls.at(-1).body.codec, 'pcma');
    assert.equal((await post('/talk', { ...nextTalk, action: 'stop' })).status, 200);

    const record = { camera: id, id: randomUUID(), view, tab, generation, audio: true, action: 'start' };
    boundId = 'c'.repeat(24);
    assert.equal((await post('/recording', record)).status, 409);
    boundId = id;
    assert.equal((await post('/recording', record)).status, 200);
    assert.equal((await post('/recording', { ...record, action: 'ticket', view: randomUUID() })).status, 410);
    assert.equal((await post('/recording', { ...record, action: 'ticket' })).status, 200);
    const download = endpoint + '/recording/download/' + ticket;
    assert.equal((await fetch(download, { headers: { Origin: 'https://other.invalid' } })).status, 403);
    assert.equal(await (await fetch(download)).text(), 'mp4');
    assert.equal((await fetch(download)).status, 404);

    const device = endpoint + '/api/devices/' + id;
    const archive = device + '/archive';
    const params = '?view=' + view;
    const session = device + '/session' + params + '&mode=archive';
    assert.equal((await fetch(session)).status, 403);
    const abort = new AbortController();
    const ready = await fetch(session, { headers: header, signal: abort.signal });
    assert.equal(ready.status, 200);
    abort.abort();
    assert.equal((await fetch(archive + params + '&date=2026-11-24&refresh=1', { headers: header })).status, 200);
    assert.equal((await fetch(archive + '?refresh=1', { headers: header })).status, 200, 'the list needs no view');
    assert.equal((await fetch(archive + '?at=1760000000', { headers: header })).status, 409);
    const lookup = archive + params + '&at=1760000000';
    assert.equal((await fetch(lookup, { headers: header })).status, 200);
    assert.equal((await fetch(lookup + '&date=2026-11-24', { headers: header })).status, 404);
    assert.equal((await fetch(lookup + '&at=1760000001', { headers: header })).status, 404);
    const stream = archive + '/1760000000' + params + '&stream=1&receipt=1&offset=4&continuous=1';
    assert.equal((await fetch(stream + '&download=1', { headers: header })).status, 404);
    const file = await fetch(stream, { headers: header });
    assert.equal(file.headers.get('x-camera-start-offset'), '4');
    assert.equal(await file.text(), 'window');
    const read = address => fetch(address, { headers: header });
    assert.equal((await read(archive + '?cacheOnly=1')).status, 200, 'the saved list is read without the camera');
    assert.equal((await read(archive + '?cacheOnly=1&refresh=1')).status, 404);
    assert.equal((await read(endpoint + '/api/devices/' + 'c'.repeat(24) + '/archive')).status, 409);
    assert.equal((await read(device + '/events?begin=1&end=2')).status, 200);
    assert.equal((await read(device + '/events?begin=1&end=2&secret=3')).status, 404);
    // A picture of the page names no client, and is still given to this page only.
    const image = device + '/event-image?ref=' + 'd'.repeat(64);
    assert.equal(await (await fetch(image)).text(), 'picture?ref=' + 'd'.repeat(64));
    assert.equal((await fetch(image, { headers: { Origin: 'https://other.invalid' } })).status, 403);
    const angle = 'e'.repeat(24);
    assert.equal(await (await fetch(device + '/angles/' + angle + '?1760000000')).text(), 'picture');
    assert.deepEqual(await (await read(device + '/angles')).json(), { angles: [] });
    const onDevice = (path, value) => post('/api/devices/' + id + path, value);
    assert.equal((await onDevice('/angles', { name: 'x'.repeat(170 * 1024) })).status, 400);
    assert.equal((await onDevice('/angles', { action: 'save' })).status, 200);
    assert.deepEqual([calls.at(-1).action, calls.at(-1).body], ['angles', { action: 'save' }]);
    assert.equal((await onDevice('/angle', { id: angle })).status, 404, 'a movement names the view that it belongs to');
    assert.deepEqual(await (await onDevice('/angle' + params, { id: angle })).json(), { moved: true });
    assert.equal(calls.at(-1).action, 'angle');
    assert.equal((await post('/api/devices/' + id + '/angle' + params, {}, 'https://other.invalid')).status, 403);
    move = false;
    assert.equal((await onDevice('/angle' + params, { id: angle })).status, 409);
    const warm = { method: 'POST', headers: { ...header, Origin: origin } };
    assert.equal((await (await fetch(device + '/catalog-warmup', warm)).json()).status, 'fresh');
    assert.equal(calls.at(-1).action, 'catalog-warmup');
    for (const path of ['/step', '/settings', '/archive/1760000000/delete'])
      assert.ok((await onDevice(path, {})).status >= 400, path + ' is not passed on');
    const readonly = { apps: ['camera'], role: 'view' };
    for (const action of ['power', 'talk'])
      assert.equal(appPolicy('/apps/camera/api/devices/' + id + '/' + action, 'POST', readonly), null);
    assert.equal(appPolicy('/apps/camera/api/live-recordings/' + id + '/start', 'POST', readonly), null);
    assert.ok(appPolicy('/apps/camera/api/devices/' + id + '/archive/1760000000', 'GET', readonly));
  },
);

test('The camera tiles of a page share one camera, one open timeline and one reader of lists', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = t.mock.method(performance, 'now', () => now);
  let now = 10_000;
  globalThis.document = { hidden: false };
  t.after(() => {
    delete globalThis.document;
    clock.mock.restore();
  });
  const pass = async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    for (let n = 0; n < 5; n++) await Promise.resolve();
  };
  const groups = createCameraGroups();
  const told = [];
  for (const lens of ['left', 'right'])
    groups.register({
      stop: (group, resume) => told.push([lens, group, resume]),
      refresh: group => told.push([lens, group]),
    });
  const release = groups.claim('pair');
  assert.equal(groups.claim('pair'), undefined, 'a camera is taken once');
  groups.stop('pair', true);
  assert.deepEqual(told.splice(0), [
    ['left', 'pair', true],
    ['right', 'pair', true],
  ]);
  release();
  assert.equal(groups.blocked('pair'), false);

  const closed = [];
  const review = (name, state) => {
    const value = { group: 'pair', engaged: false, loading: false, ...state };
    groups.openReview(value, () => {
      closed.push(name);
      groups.closedReview(value);
    });
    return value;
  };
  review('first');
  const playing = review('playing', { engaged: true });
  const last = review('last');
  assert.deepEqual(closed, ['first'], 'a recording that plays stays beside another timeline');
  groups.leaveRecording('pair', last);
  assert.deepEqual(closed, ['first', 'playing']);
  assert.ok(playing.engaged);

  const reads = [];
  const list = (name, patch) => ({
    liveSince: () => 10_000,
    timelineOpen: () => false,
    allowed: () => true,
    changed() {},
    read: () => new Promise(resolve => reads.push({ name, done: () => resolve({ updated: true, retryMs: 300_000 }) })),
    ...patch,
  });
  const remove = [
    list('live'),
    list('open', { timelineOpen: () => true }),
    list('unseen', { liveSince: () => undefined }),
    list('off', { allowed: () => false }),
  ].map(groups.lists.add);
  const names = () => reads.map(({ name }) => name);
  groups.lists.wake(0);
  await pass(0);
  assert.deepEqual(names(), [], 'a picture settles before its list is read');
  await pass(1600);
  assert.deepEqual(names(), ['open'], 'an open timeline goes first');
  groups.lists.wake(0);
  await pass(1000);
  assert.deepEqual(names(), ['open'], 'one list at a time');
  reads[0].done();
  await pass(0);
  await pass(400);
  assert.deepEqual(names(), ['open', 'live']);
  reads[1].done();
  await pass(0);
  await pass(60_000);
  assert.deepEqual(names(), ['open', 'live'], 'a fresh list is not asked for again');
  for (const end of remove) end();
});

const dreameId = dreameShortcutFixtureId;
const otherDreame = '00000000-0000-4000-8000-000000000002';
const commandId = 'b85eda5c-6f17-44de-b28c-a630ad16d890';
const startDreame = { id: commandId, issuedAt: 1781000000000, kind: 'start' };
const dreameSession = {
  apiVersion: 1,
  csrf: 'a47ef08a-be5e-4fd4-a990-741910196e16',
  snapshot: { device: { id: dreameId, name: 'Fixture robot' }, connection: 'online', phase: 'idle', battery: 51 },
};

test('Dreame shortcut binds robot identity and limits controls to the observed phase and role', () => {
  const selected = decodeDreameShortcut(dreameId, dreameSession);
  assert.deepEqual(dreameShortcutActions(selected), ['start', 'dock']);
  assert.deepEqual(dreameShortcutActions({ ...selected, phase: 'docked' }), ['start']);
  const cleaning = { ...selected, phase: 'cleaning', workActive: true, canCancel: true };
  assert.deepEqual(dreameShortcutActions(cleaning), ['pause', 'stop']);
  assert.deepEqual(dreameShortcutActions({ ...cleaning, phase: 'paused' }), ['resume', 'stop']);
  assert.deepEqual(dreameShortcutActions({ ...cleaning, connection: 'stale' }), ['stop']);
  assert.deepEqual(dreameShortcutActions({ ...cleaning, connection: 'reconnecting' }), []);
  assert.deepEqual(dreameShortcutActions({ ...cleaning, phase: 'stationBusy' }), []);
  for (const jobControl of ['pause', 'resume']) {
    const atStation = {
      ...dreameSession.snapshot,
      phase: 'stationBusy',
      workActive: true,
      canCancel: true,
      jobControl,
    };
    assert.deepEqual(dreameShortcutActions(decodeDreameShortcut(dreameId, { snapshot: atStation })), [jobControl]);
  }
  assert.equal(decodeDreameShortcut(otherDreame, dreameSession), null);
  const progress = { cleaningProgress: 42, cleaningTask: { program: 'sweepThenMop', stage: 1, stages: 2 } };
  const measured = decodeDreameShortcut(dreameId, { snapshot: { ...dreameSession.snapshot, ...progress } });
  assert.deepEqual(
    [measured.battery, measured.cleaningProgress, measured.cleaningTask],
    [51, 42, { stage: 1, stages: 2 }],
  );
  assert.deepEqual(decodeDreameShortcut(dreameId, { snapshot: measured }), measured);
  const estimated = decodeDreameShortcut(dreameId, { snapshot: { ...dreameSession.snapshot, cleaningEstimate: 40 } });
  assert.deepEqual([estimated.cleaningProgress, estimated.cleaningEstimate], [undefined, 40]);
  const silent = { ...dreameSession.snapshot, cleaningProgress: null, cleaningTask: { stage: null, stages: 2 } };
  assert.deepEqual(decodeDreameShortcut(dreameId, { snapshot: silent }), selected);
  assert.throws(() => decodeDreameShortcut(dreameId, { snapshot: { ...silent, cleaningProgress: 101 } }));
  assert.throws(() => decodeDreameShortcut(dreameId, { ...dreameSession, apiVersion: 2 }));
  assert.throws(() => decodeDreameShortcut(dreameId, { snapshot: { ...dreameSession.snapshot, battery: 101 } }));
  assert.throws(() => readDreameIntent({ ...startDreame, kind: 'drive' }));
  assert.throws(() => readDreameIntent({ ...startDreame, deviceId: otherDreame }));
  assert.throws(() => decodeDreameShortcutReceipt(commandId, { id: otherDreame, status: 'verified' }));
  const sharedRun = { id: otherDreame, state: 'review', controlPaused: true, durableControl: true };
  const coordinated = decodeDreameShortcut(dreameId, {
    ...dreameSession,
    snapshot: { ...dreameSession.snapshot, coordinationArmed: true, sharedRun },
  });
  assert.deepEqual(dreameShortcutActions(coordinated), ['resume', 'stop']);
  assert.deepEqual(dreameShortcutActions({ ...coordinated, sharedRun: undefined, phase: 'docked' }), ['start']);
  for (const [kind, expected] of [
    ['pause', 'coordinatedPause'],
    ['resume', 'coordinatedResume'],
    ['stop', 'coordinatedStop'],
  ]) {
    const intent = readDreameIntent({ ...startDreame, kind, run: otherDreame });
    assert.deepEqual(dreameCommandBody(dreameId, intent).command, { kind: expected, run: otherDreame });
  }
  assert.throws(() => readDreameIntent({ ...startDreame, kind: 'start', run: otherDreame }));

  const app = '/apps/dreame/api/v1/';
  const view = { apps: ['dreame'], role: 'view' };
  assert.ok(appPolicy(app + 'session', 'GET', view));
  assert.ok(appPolicy(app + 'commands/' + commandId, 'GET', view));
  assert.equal(appPolicy(app + 'commands', 'POST', view), null);
  assert.ok(appPolicy(app + 'commands', 'POST', { ...view, role: 'control' }));
  assert.equal(appPolicy(app + 'session', 'GET', { apps: [], role: 'control' }), null);
  const native = app + 'devices/' + commandId + '/native-shortcuts';
  assert.ok(appPolicy(native, 'GET', view));
  assert.ok(appPolicy(native + '/32', 'GET', view));
  assert.equal(appPolicy(native + '/32', 'POST', { ...view, role: 'control' }), null);
  assert.equal(appPolicy(native, 'POST', view), null);
  assert.ok(appPolicy(native, 'POST', { ...view, role: 'control' }));
  assert.equal(appPolicy(native + '/trial', 'POST', view), null);
  assert.equal(appPolicy(native + '/trial', 'POST', { ...view, role: 'control' }), null);
  assert.equal(appPolicy(native + '/4294967296', 'GET', view), null);
});

test('Dreame local shortcut scopes credentials and looks up a lost response without resending the command', async t => {
  const cookie = 'dreame_local=b73529a8-718a-4d7e-a88a-84983e2fbe0e';
  const generation = 'cb6242fc-c795-40be-9f4b-bcf72a34e12d';
  const scopedSession = { ...dreameSession, snapshot: { ...dreameSession.snapshot, runtimeGeneration: generation } };
  const received = [];
  let phase = 'idle';
  const upstream = await listen(t, async (req, res) => {
    if (req.url === dreameSessionPath(dreameId) || req.url === dreameSessionPath(otherDreame)) {
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers['x-dreame-csrf'], undefined);
      res.setHeader('Set-Cookie', ['unrelated=upstream-secret', cookie + '; Path=/; HttpOnly']);
      return json(res, 200, { ...scopedSession, snapshot: { ...scopedSession.snapshot, phase } });
    }
    assert.equal(req.headers.cookie, cookie);
    received.push(req.method + ' ' + req.url);
    if (req.method === 'GET') return json(res, 200, { id: commandId, status: 'verified' });
    assert.equal(req.headers['x-dreame-csrf'], dreameSession.csrf);
    assert.equal(req.headers.origin, 'http://127.0.0.1:' + upstream);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
      id: commandId,
      deviceId: dreameId,
      issuedAt: startDreame.issuedAt,
      command: { kind: 'start' },
    });
    phase = 'cleaning';
    req.socket.destroy();
  });
  const hub = await listen(t, (req, res) =>
    handleShortcut(req, res, new URL(req.url, origin), origin, { dreame: upstream }, json),
  );
  const origin = 'http://127.0.0.1:' + hub;
  const base = origin + '/api/v1/shortcuts/dreame/';
  const endpoint = base + dreameId;
  const headers = { 'X-HomeHub-Client': 'shortcut', 'X-Dreame-CSRF': 'untrusted', Cookie: 'dreame_local=untrusted' };
  const post = (url, intent) =>
    fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(intent),
    });
  const read = await fetch(endpoint, { headers });
  assert.equal(read.status, 200);
  assert.equal(read.headers.getSetCookie().length, 0);
  assert.deepEqual(await read.json(), { snapshot: decodeDreameShortcut(dreameId, scopedSession) });
  assert.deepEqual(await (await fetch(base + otherDreame, { headers })).json(), { snapshot: null });
  assert.equal((await post(base + otherDreame, startDreame)).status, 409);
  assert.equal((await post(endpoint, { ...startDreame, kind: 'pause' })).status, 409);
  assert.deepEqual(received, []);
  assert.equal((await post(endpoint, startDreame)).status, 503);
  const receipt = await fetch(endpoint + '/receipts/' + commandId, { headers });
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { id: commandId, status: 'verified' });
  assert.equal((await fetch(base + otherDreame + '/receipts/' + commandId, { headers })).status, 409);
  const scope = '?runtimeDevice=' + dreameId + '&runtimeGeneration=' + generation;
  assert.deepEqual(received, ['POST /api/v1/commands' + scope, 'GET /api/v1/commands/' + commandId + scope]);
});

test('local shortcut relay scopes cookies and commands, refuses redirects and never retries a write', async t => {
  let token = 'first',
    writes = 0,
    mode = 'normal',
    calls = 0;
  const upstream = await listen(t, async (req, res) => {
    calls++;
    assert.equal(req.headers['authorization'], undefined);
    if (req.url === '/') {
      res.setHeader('Set-Cookie', ['unrelated=bad; Path=/', `homehub_aircare=${token}; HttpOnly`]);
      return res.end('page');
    }
    assert.equal(req.headers.cookie, 'homehub_aircare=' + token);
    assert.equal(req.headers['x-aircare-client'], 'web');
    assert.equal(req.headers['sec-fetch-site'], 'same-origin');
    if (req.method === 'GET') {
      assert.equal(req.url, '/api/devices?viewing=01234567');
      if (mode === 'redirect') return res.writeHead(302, { Location: '/private' }).end();
      if (mode === 'oversize')
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(' '.repeat(1024 * 1024 + 1));
      return json(res, 200, {
        devices: [{ id: air.id, name: 'Air', availability: 'online', values: { power: true }, controls: ['power'] }],
      });
    }
    writes++;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/devices/01234567/command');
    assert.equal(req.headers.origin, 'http://127.0.0.1:' + upstream);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { field: 'power', value: false });
    if (mode === 'refused') return res.writeHead(409, { 'X-HomeHub-Dispatch': 'none' }).end();
    if (mode === 'lost') return req.socket.destroy();
    return json(res, 200, { outcome: { state: 'verified', code: 'ok', retryable: false } });
  });
  const hub = await listen(t, (req, res) =>
    handleShortcut(req, res, new URL(req.url, origin), origin, { aircare: upstream }, json),
  );
  const origin = 'http://127.0.0.1:' + hub;
  const endpoint = origin + '/api/v1/shortcuts/aircare/01234567';
  const headers = { 'X-HomeHub-Client': 'shortcut' };
  const read = () => fetch(endpoint, { headers: { ...headers, authorization: 'ignored', cookie: 'unrelated=secret' } });
  const write = (action, extra = {}) =>
    fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, Origin: origin, 'Content-Type': 'application/json', ...extra },
      body: JSON.stringify(action),
    });
  const initial = await read();
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('Set-Cookie'), null);
  assert.equal(decodeCard(air, await initial.json()).controls.length, 1);
  token = 'replacement';
  assert.equal((await read()).status, 200);
  const before = calls;
  assert.equal((await write({ field: 'power', value: false }, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await write({ field: 'power', value: false }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const invalid = await write({ field: 'token', value: 1 });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('X-HomeHub-Dispatch'), 'none');
  assert.equal((await fetch(endpoint)).status, 403);
  assert.equal((await fetch(endpoint + '?path=/admin', { headers })).status, 404);
  assert.equal(calls, before);
  assert.equal((await write({ field: 'power', value: false })).status, 200);
  mode = 'lost';
  const lost = await write({ field: 'power', value: false });
  assert.equal(lost.status, 503);
  assert.equal(writes, 2);
  assert.equal(lost.headers.get('X-HomeHub-Dispatch'), null);
  mode = 'refused';
  const refused = await write({ field: 'power', value: false });
  assert.equal(refused.status, 409);
  assert.equal(writes, 3);
  assert.equal(refused.headers.get('X-HomeHub-Dispatch'), 'none');
  mode = 'redirect';
  assert.equal((await read()).status, 503);
  mode = 'oversize';
  assert.equal((await read()).status, 503);
});

test('native shortcut contracts accept actual DEV fixture replies and mutate through the existing APIs', () => {
  for (const target of [lamp, air, sw, climate]) {
    const fixture = createFixtures(target.app);
    const result = fixture.handle('GET', new URL(readPath(target), 'http://127.0.0.1'));
    const id = target.app === 'lighting' ? result.body.device.id : result.body.devices[0].id;
    const selected = { ...target, id };
    const card = decodeCard(selected, result.body);
    assert.ok(card.online && card.controls.length);
    const action = card.controls[0];
    const plan = commandPlan(selected, { field: action.field, value: action.value });
    const updated = fixture.handle(plan.method, new URL(plan.path, 'http://127.0.0.1'), plan.body);
    assert.equal(updated.status, 200);
    assert.equal(commandVerified(updated.body), true);
  }
});

// Exercise the same enrolled DEV devices as the mixed-layout browser test,
// through the actual Hub relay rather than replacing the browser's API replies.
test('mixed dashboard DEV devices read and toggle through the local shortcut relay', async t => {
  const targets = [
    { app: 'aircare', id: '386af412' },
    { app: 'climate', id: 'demo-climate' },
    { app: 'switcher', id: '000000000000000000000001' },
    { app: 'lighting', id: 'demo-lamp' },
  ];
  const ports = {},
    upstreamWrites = [];
  for (const target of targets) {
    const fixture = createFixtures(target.app);
    ports[target.app] = await listen(t, async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/') return res.end('DEV page');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      if (req.method !== 'GET') upstreamWrites.push({ app: target.app, method: req.method, path: req.url, body });
      const result = fixture.handle(req.method, url, body);
      return json(res, result.status, result.body);
    });
  }
  const hub = await listen(t, (req, res) =>
    handleShortcut(req, res, new URL(req.url, origin), origin, ports, json, { mock: true }),
  );
  const origin = 'http://127.0.0.1:' + hub;
  const headers = { 'X-HomeHub-Client': 'shortcut' };
  for (const target of targets) {
    const url = `${origin}/api/v1/shortcuts/${target.app}/${target.id}`;
    async function readCard() {
      const result = await fetch(url, { headers });
      assert.equal(result.status, 200, target.app);
      const card = decodeCard(target, await result.json());
      assert.ok(card?.online && card.controls.length, target.app);
      return card;
    }
    const original = await readCard();
    const field = target.app === 'lighting' ? 'main_power' : 'power';
    const action = original.controls.find(control => control.field === field);
    assert.ok(action, target.app);
    const send = async control => {
      const payload = { field: control.field, value: control.value };
      const plan = commandPlan(target, payload);
      const before = upstreamWrites.length;
      const result = await fetch(url, {
        method: 'POST',
        headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(result.status, 200, target.app);
      assert.equal(commandVerified(await result.json()), true);
      assert.deepEqual(upstreamWrites.slice(before), [
        { app: target.app, method: plan.method, path: plan.path, body: plan.body },
      ]);
    };
    await send(action);
    const changed = (await readCard()).controls.find(control => control.field === field);
    assert.notEqual(changed.value, action.value, target.app);
    assert.equal(changed.selected, !action.selected, target.app);
    await send(changed);
    const restored = (await readCard()).controls.find(control => control.field === field);
    assert.deepEqual(restored, action, target.app);
  }
  assert.equal(upstreamWrites.length, targets.length * 2);
});

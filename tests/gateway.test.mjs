import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { connect } from 'node:tls';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayAccess, gatewaySettings, gatewayTls } from '../platform/gateway-access.mjs';
import { gatewayHost } from '../platform/gateway-host.mjs';
import { mountedHtml } from '../platform/gateway-proxy.mjs';
import { listenGateway } from '../platform/gateway.mts';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

test('LAN settings accept only private addresses and bounded private subnets', () => {
  const value = { enabled: true, address: '192.168.1.20', hostname: 'homehub.home.arpa', port: 38738, subnets: ['192.168.1.0/24'] };
  const settings = gatewaySettings(value, [38732]);
  assert.equal(settings.accepts('192.168.1.31'), true);
  assert.equal(settings.accepts('192.168.2.1'), false);
  assert.equal(settings.accepts('127.0.0.1'), false);
  for (const edit of [{ address: '0.0.0.0' }, { address: '127.0.0.1' }, { port: 38732 },
    { subnets: ['0.0.0.0/0'] }, { subnets: ['192.168.1.30/24'] }, { hostname: 'test.local@attacker.invalid' }]) {
    assert.throws(() => gatewaySettings({ ...value, ...edit }, [38732]));
  }
});

test('mounted pages contain the portal link when the local HomeHub port was changed', () => {
  const html = '<a href="http://127.0.0.1:43210/">Home</a><a href="http://127.0.0.1:43211/">Other</a><script src="/app.js"></script>';
  assert.equal(mountedHtml(html, 'lighting', 'http://127.0.0.1:43210'),
    '<a href="/">Home</a><a href="http://127.0.0.1:43211/">Other</a><script src="/apps/lighting/app.js"></script>');
});

test('LAN listener retries a busy port and reloads TLS without dropping the listener', { timeout: 30000 }, async t => {
  const busy = createServer();
  let host;
  const folder = await testWorkspace(t, 'lan', () => { host?.shutdown(); busy.close(); });
  await testCertificate(folder);
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const port = busy.address().port;
  const access = await gatewayAccess(folder);
  const config = { address: '127.0.0.1', hostname: 'localhost', port, origin: `https://localhost:${port}`,
    homeOrigin: 'http://127.0.0.1:38732', accepts: value => value === '127.0.0.1' };
  let listenAttempts = 0;
  const events = [];
  host = gatewayHost(enabled => { enabled(true); return config; }, () => gatewayTls(folder, 'localhost'),
    (settings, tls) => {
      listenAttempts++;
      return listenGateway(settings, folder, access, { target: () => null, status: () => [] }, tls);
    }, () => access.shutdown(), value => events.push(value));
  const now = Date.now();
  await host.tick(now);
  assert.equal(host.status().error, 'lanStartupFailed');
  await host.tick(now + 1000);
  assert.equal(listenAttempts, 1);
  await new Promise(resolve => busy.close(resolve));
  await host.tick(now + 3000);
  assert.equal(host.status().listening, true);
  assert.equal(host.status().certificateExpiresSoon, true);
  function certificate() {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port, servername: 'localhost', rejectUnauthorized: false });
      socket.on('error', reject);
      socket.on('secureConnect', () => { resolve(socket.getPeerCertificate().fingerprint256); socket.destroy(); });
    });
  }
  const original = await certificate();
  await testCertificate(folder);
  await host.tick(now + 34000);
  assert.notEqual(await certificate(), original);
  assert.equal(listenAttempts, 2);
  assert.deepEqual(events, ['lanStartupFailed', 'ready']);
});

test('HTTPS portal isolates permissions, relays streams, and revokes open connections', { timeout: 30000 }, async t => {
  let gateway;
  let upstream;
  let access;
  const peers = new Set();
  const directory = await testWorkspace(t, 'lan', () => {
    access?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    for (const peer of peers) peer.destroy();
    upstream?.closeAllConnections();
    upstream?.close();
  });
  const ca = await testCertificate(directory);
  access = await gatewayAccess(directory);
  const viewer = await access.update('set', 'viewer', 'view', 'camera,switcher,climate');
  const operator = await access.update('set', 'operator', 'control', 'switcher');
  const calls = [];
  upstream = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': ['tadiran_climate_session=abc_123; Path=/', 'alien=token'] });
      return res.end('<a href="/assets/app.js">Go</a>');
    }
    if (req.url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.write('data: update\n\n');
    }
    if (req.headers.range) {
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 4-7/8', 'Accept-Ranges': 'bytes' });
      return res.end('clip');
    }
    if (req.url.includes('/archive/12?')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': 'video/mp4',
        'X-Camera-Media-Speed': new URL(req.url, 'http://localhost').searchParams.get('speed'),
        'X-Camera-Run-End': '120', 'X-Camera-Start-Offset': '182', 'Server-Timing': 'archive;dur=8',
      });
      return res.end('framed-data');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  });
  upstream.on('upgrade', (req, socket) => {
    peers.add(socket);
    socket.on('close', () => peers.delete(socket));
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port;
  let upstreamAvailable = true;
  const settings = { address: '127.0.0.1', hostname: 'localhost', port: 0, origin: '', homeOrigin: local,
    accepts: address => address === '127.0.0.1' };
  gateway = await listenGateway(settings, directory, access, {
    target: async () => upstreamAvailable ? local : null,
    status: async ids => ids.map(id => ({ id, status: 'ready' })),
  });
  settings.origin = 'https://localhost:' + gateway.address().port;

  const send = (path, options = {}) => new Promise((resolve, reject) => {
    const { method = 'GET', body, headers } = options;
    const req = request(settings.origin + path, { ca, servername: 'localhost', family: 4, agent: false, method, headers: {
      ...body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, ...headers,
    } }, res => {
      if (options.streaming) return resolve(res);
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  const login = async ({ name, accessKey }) => {
    const res = await send('/session', { method: 'POST', body: JSON.stringify({ name, key: accessKey }),
      headers: { Origin: settings.origin, 'X-HomeHub-LAN': 'portal' } });
    assert.equal(res.status, 200);
    assert.match(res.headers['set-cookie'][0], /^__Host-.*; Secure; HttpOnly; SameSite=Strict$/);
    return res.headers['set-cookie'][0].split(';')[0];
  };
  const withSession = cookie => ({ Cookie: cookie, Origin: settings.origin });
  const app = '/apps/switcher/api/devices/012345/power';
  const media = '/apps/camera/api/devices/0123456789abcdef01234567/archive/12';
  assert.equal((await send('/api/v1/status')).status, 401);
  const portal = await send('/');
  assert.match(portal.body, /data-presentation="portal"/);
  assert.match(portal.body, /src="\/portal-presentation.js"/);
  const presentation = await send('/portal-presentation.js');
  assert.equal(presentation.status, 200);
  assert.match(presentation.headers['content-type'], /^text\/javascript/);
  assert.match(presentation.body, /homeHubPresentation/);
  const manifest = await send('/homehub.webmanifest');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers['content-type'], 'application/manifest+json');
  for (const icon of JSON.parse(manifest.body).icons) {
    const image = await send(icon.src, { method: 'HEAD' });
    assert.equal(image.status, 200);
    assert.equal(image.headers['content-type'], 'image/png');
    assert.ok(Number(image.headers['content-length']) > 100);
    assert.equal(image.body, '');
  }
  assert.equal((await send('/', { headers: { Host: 'invalid.local' } })).status, 403);
  const session = await login(viewer);
  assert.deepEqual(JSON.parse((await send('/api/v1/status', { headers: withSession(session) })).body).apps.map(app => app.id),
    ['camera', 'switcher', 'climate']);
  assert.equal((await send('/apps/dreame/', { headers: withSession(session) })).status, 403);
  assert.equal((await send('/apps/switcher/api/backup', { headers: withSession(session) })).status, 403);
  assert.equal((await send('/apps/switcher/api/devices/%252e%252e/state', { headers: withSession(session) })).status, 403);
  assert.equal((await send(app, { method: 'POST', headers: withSession(session), body: '{}' })).status, 403);
  const control = await login(operator);
  assert.equal((await send(app, { method: 'POST', headers: { ...withSession(control), Origin: 'https://other.local' }, body: '{}' })).status, 403);
  assert.equal(calls.length, 0);
  upstreamAvailable = false;
  assert.equal((await send('/apps/climate/', { headers: withSession(session) })).status, 503);
  assert.equal(calls.length, 0);
  upstreamAvailable = true;
  assert.equal((await send(app, { method: 'POST', headers: { ...withSession(control), Authorization: 'Bearer discard' }, body: '{}' })).status, 200);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers.origin, local);
  const html = await send('/apps/climate/', { headers: withSession(session) });
  assert.match(html.body, /href="\/apps\/climate\/assets\/app.js"/);
  assert.deepEqual(html.headers['set-cookie'], ['__Secure-hh-tadiran_climate_session=abc_123; Path=/apps/climate/; Secure; HttpOnly; SameSite=Strict']);
  const range = await send(media, { headers: { ...withSession(session), Range: 'bytes=4-7' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers['content-range'], 'bytes 4-7/8');
  assert.equal(range.body, 'clip');
  for (const speed of ['4', '16']) {
    const recording = await send(`${media}?speed=${speed}`, { headers: withSession(session) });
    assert.equal(recording.status, 200);
    assert.equal(recording.headers['content-type'], 'application/octet-stream');
    assert.equal(recording.headers['x-camera-video-type'], 'video/mp4');
    assert.equal(recording.headers['x-camera-media-speed'], speed);
    assert.equal(recording.headers['x-camera-run-end'], '120');
    assert.equal(recording.headers['x-camera-start-offset'], '182');
    assert.equal(recording.headers['server-timing'], 'archive;dur=8');
    assert.equal(recording.body, 'framed-data');
  }
  const stream = await send('/apps/switcher/api/events', { streaming: true, headers: withSession(session) });
  const [chunk] = await once(stream, 'data');
  assert.match(chunk.toString(), /data: update/);
  const websocket = await new Promise((resolve, reject) => {
    const req = request(settings.origin + '/apps/camera/stream?id=' + '0'.repeat(24), { ca, family: 4, agent: false, headers: {
      ...withSession(session), Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    } });
    req.on('upgrade', (_response, socket) => { socket.on('error', reject); resolve(socket); });
    req.on('response', res => reject(new Error('Expected upgrade, received ' + res.statusCode)));
    req.on('error', reject);
    req.end();
  });
  stream.on('error', () => {});
  const closed = Promise.all([new Promise(resolve => stream.once('close', resolve)), once(websocket, 'close')]);
  await access.update('revoke', 'viewer');
  await closed;
  assert.equal((await send('/api/v1/status', { headers: withSession(session) })).status, 401);
  const database = await fs.readFile(join(directory, 'lan-accounts.json'), 'utf8');
  assert.equal(database.includes(operator.accessKey), false);
});

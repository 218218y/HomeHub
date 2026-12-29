import assert from 'node:assert/strict';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { connect } from 'node:tls';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import {
  gatewayAccess,
  gatewaySettings,
  gatewayTls,
  acmePemDirectory,
  publishTailnetCertificate,
  validateAcmeChain,
  sessionAge,
  sessionCookie,
} from '../platform/gateway-access.mts';
import { deviceName } from '../platform/gateway-device.mts';
import { gatewayHost } from '../platform/gateway-host.mts';
import { cloudOrigins, cloudFramePolicy, isCameraCard } from '../platform/cloud-origin.mts';
import { buildCloudWeb } from '../scripts/build-cloud-web.mts';
import { withoutManifest } from '../platform/gateway-proxy.mts';
import { listenGateway } from '../platform/gateway.mts';
import { homeSettings } from '../platform/home-settings.mts';
import { connectionLink, deviceKind, isUserName } from '../platform/remote-desktop.mjs';
import { appPolicy } from '../platform/gateway-policy.mts';
import { gatewayBinding } from '../platform/gateway-network.mts';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

test('Only authorized controllers may edit shared climate and lighting schedules through the gateway', () => {
  const control = { apps: ['climate', 'lighting'], role: 'control' };
  const view = { ...control, role: 'view' };
  for (const prefix of ['/apps/climate/api', '/apps/lighting/api/lighting']) {
    for (const [suffix, method] of [
      ['/schedules', 'POST'],
      ['/schedules/example', 'PATCH'],
      ['/schedules/example', 'DELETE'],
      ['/schedules/example/skip', 'POST'],
    ]) {
      assert.ok(appPolicy(prefix + suffix, method, control));
      assert.equal(appPolicy(prefix + suffix, method, view), null);
      assert.equal(appPolicy(prefix + suffix, method, { ...control, apps: [] }), null);
    }
    assert.ok(appPolicy(prefix + '/backup', 'POST', control));
    assert.equal(appPolicy(prefix + '/backup', 'GET', view), null);
  }
  assert.ok(appPolicy('/apps/climate/api/schedule-batch', 'POST', control));
  assert.equal(appPolicy('/apps/climate/api/schedule-batch', 'POST', view), null);
});

test('LAN settings accept only private addresses and bounded private subnets', () => {
  const value = {
    enabled: true,
    address: '192.168.1.20',
    hostname: 'homehub.home.arpa',
    port: 38738,
    subnets: ['192.168.1.0/24'],
  };
  const settings = gatewaySettings(value, [38732]);
  assert.equal(settings.accepts('192.168.1.31'), true);
  assert.equal(settings.accepts('192.168.2.1'), false);
  assert.equal(settings.accepts('127.0.0.1'), false);
  for (const edit of [
    { address: '0.0.0.0' },
    { address: '127.0.0.1' },
    { port: 38732 },
    { subnets: ['0.0.0.0/0'] },
    { subnets: ['192.168.1.30/24'] },
    { hostname: 'test.local@attacker.invalid' },
  ]) {
    assert.throws(() => gatewaySettings({ ...value, ...edit }, [38732]));
  }
});

test('a page behind the gateway leaves the install manifest to the portal', () => {
  const icon = '<link rel="icon" href="./climate-icon.png">';
  assert.equal(withoutManifest(icon + '<link href="./climate.webmanifest" rel="manifest">'), icon);
});

test('LAN listener retries a busy port and reloads TLS without dropping the listener', { timeout: 30000 }, async t => {
  const busy = createServer();
  let host;
  const folder = await testWorkspace(t, 'lan', () => {
    host?.shutdown();
    busy.close();
  });
  await testCertificate(folder);
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const port = busy.address().port;
  const access = await gatewayAccess(folder);
  const config = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port,
    origin: `https://localhost:${port}`,
    homeOrigin: 'http://127.0.0.1:38732',
    accepts: value => value === '127.0.0.1',
  };
  let listenAttempts = 0;
  const events = [];
  host = gatewayHost(
    enabled => {
      enabled(true);
      return config;
    },
    () => gatewayTls(folder, 'localhost'),
    (settings, tls) => {
      listenAttempts++;
      return listenGateway(settings, folder, access, { target: () => null, status: () => [] }, tls);
    },
    () => access.shutdown(),
    value => events.push(value),
  );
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
      socket.on('secureConnect', () => {
        resolve(socket.getPeerCertificate().fingerprint256);
        socket.destroy();
      });
    });
  }
  const original = await certificate();
  // win-acme exports PEMs separately. An intermediate mismatched pair cannot
  // evict the last usable TLS context or drop existing sessions.
  const previousKey = await fs.readFile(join(folder, 'lan-key.pem'));
  await testCertificate(folder);
  const renewedKey = await fs.readFile(join(folder, 'lan-key.pem'));
  await fs.writeFile(join(folder, 'lan-key.pem'), previousKey);
  await host.tick(now + 34000);
  assert.equal(host.status().error, 'lanCertificateReloadFailed');
  assert.equal(await certificate(), original);
  assert.equal(host.status().listening, true);
  await fs.writeFile(join(folder, 'lan-key.pem'), renewedKey);
  await host.tick(now + 38000);
  assert.equal(host.status().error, null);
  assert.notEqual(await certificate(), original);
  assert.equal(listenAttempts, 2);
  assert.deepEqual(events, ['lanStartupFailed', 'ready', 'lanCertificateReloadFailed']);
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
  const operator = await access.update('set', 'operator', 'control', 'switcher,dreame,camera,lighting,aircare');
  const calls = [];
  const activity = [];
  const archiveSessionReleased = Promise.withResolvers();
  upstream = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, headers: req.headers });
    if (
      /^\/api\/devices\/[a-f0-9]{24}\/session\?/.test(req.url) &&
      new URL(req.url, 'http://localhost').searchParams.get('mode') === 'archive'
    ) {
      res.once('close', archiveSessionReleased.resolve);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.flushHeaders();
    }
    if (req.url.endsWith('/voice/custom')) {
      // The engine reads the whole pack before it answers.
      let received = 0;
      req.on('data', chunk => (received += chunk.length));
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ received })));
      return;
    }
    if (req.url === '/cameras/') {
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><head></head><body>Camera</body></html>');
    }
    if (req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': [
          'tadiran_climate_session=abc_123; Path=/',
          'yeelight_diagnostics=lighting_2; Path=/',
          'homehub_aircare=air_3; Path=/',
          'alien=token',
        ],
      });
      return res.end('<html><head></head><body><a href="./assets/app.js">Go</a></body></html>');
    }
    const expected = {
      '/api/overview': 'tadiran_climate_session=abc_123',
      '/api/lighting/overview': 'yeelight_diagnostics=lighting_2',
      '/api/devices?viewing=first': 'homehub_aircare=air_3',
    }[req.url];
    if (expected) {
      if (req.headers.cookie !== expected) return res.writeHead(401).end();
    }
    if (req.url === '/api/lighting/devices/fixture/state') return res.writeHead(401).end();
    if (req.url === '/assets/dreame.css') {
      const body = '@font-face{src:url(./heebo-hebrew-wght-normal-BPH8bhzJ.woff2)}';
      return res
        .writeHead(200, {
          'Content-Type': 'text/css',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'max-age=60',
        })
        .end(body);
    }
    if (req.url === '/assets/heebo-hebrew-wght-normal-BPH8bhzJ.woff2')
      return res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=604800' }).end('font');
    if (/^\/api\/v1\/devices\/a8ca7f58-93e9-40af-b467-995639bba9b8\/maps\/7\/exclusion-(plans|run)$/.test(req.url)) {
      if (req.method === 'POST' && req.headers['x-dreame-csrf'] !== 'csrf-proof') return res.writeHead(403).end();
      const run = req.url.endsWith('exclusion-run');
      const payload = run
        ? {
            phase: req.method === 'POST' ? 'preparing' : 'idle',
            restriction: req.method === 'POST' ? 'unknown' : 'inactive',
            levelOverrides: true,
          }
        : req.method === 'POST'
          ? { saved: [], preview: null }
          : [];
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(req.method === 'HEAD' ? undefined : JSON.stringify(payload));
    }
    if (req.url === '/api/v1/obstacles/a8ca7f58-93e9-40af-b467-995639bba9b8/photo') {
      return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('fixture-photo');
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
      const speed = new URL(req.url, 'http://localhost').searchParams.get('speed');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'X-Camera-Video-Type': 'video/mp4',
        // The service reports either a compressed read or a player-side rate.
        ...(speed === '1' ? { 'X-Camera-Rate-Mode': 'client' } : { 'X-Camera-Media-Speed': speed }),
        'X-Camera-Run-End': '120',
        'X-Camera-Start-Offset': '182',
        'Server-Timing': 'archive;dur=8',
      });
      return res.end('framed-data');
    }
    const dispatch = new URL(req.url, 'http://localhost').searchParams.get('dispatch');
    if (dispatch)
      return res
        .writeHead(409, {
          'Content-Type': 'application/json',
          ...(dispatch !== 'unmarked' && { 'X-HomeHub-Dispatch': dispatch }),
        })
        .end('{"detail":"busy"}');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  });
  let badHandshake = false;
  upstream.on('upgrade', (req, socket) => {
    peers.add(socket);
    socket.on('close', () => peers.delete(socket));
    const accept = badHandshake
      ? Buffer.alloc(20).toString('base64')
      : createHash('sha1')
          .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
          .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port;
  let upstreamAvailable = true;
  const settings = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port: 0,
    origin: '',
    homeOrigin: local,
    accepts: address => address === '127.0.0.1',
  };
  gateway = await listenGateway(settings, directory, access, {
    target: async () => (upstreamAvailable ? local : null),
    status: async ids =>
      ids.map(id => ({
        id,
        label: id,
        status: 'ready',
        available: true,
        url: '/apps/' + id + (id === 'camera' ? '/cameras/' : '/'),
      })),
    activity: entry => activity.push(entry),
  });
  settings.origin = 'https://localhost:' + gateway.address().port;

  const send = (path, options = {}) =>
    new Promise((resolve, reject) => {
      const { method = 'GET', body, headers } = options;
      const req = request(
        settings.origin + path,
        {
          ca,
          servername: 'localhost',
          family: 4,
          agent: false,
          method,
          signal: options.signal,
          headers: {
            ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
            ...headers,
          },
        },
        res => {
          if (options.streaming) return resolve(res);
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  const login = async ({ name, accessKey }) => {
    const res = await send('/session', {
      method: 'POST',
      body: JSON.stringify({ name, key: accessKey }),
      headers: { Origin: settings.origin, 'X-HomeHub-LAN': 'portal' },
    });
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
  assert.match(portal.body, /זכור אותי במכשיר הזה/);
  assert.equal(portal.headers['x-frame-options'], 'DENY');
  assert.match(portal.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(portal.body, /src="\/portal-presentation.js"/);
  assert.match(portal.body, /class="home-page"/);
  assert.match(portal.body, /id="home-shortcuts"/);
  assert.match(portal.headers['content-security-policy'], /frame-src 'self'/);
  assert.match(portal.headers['content-security-policy'], /media-src 'self' blob:/);
  assert.equal((await send('/assets/gateway-home.js')).status, 401);
  for (const path of ['/assets/base.css', '/assets/style.css', '/assets/icons.svg', '/assets/presentation.css']) {
    assert.equal((await send(path)).status, 200);
  }
  // The typeface lies beside the style sheet, also beside that of a downloaded release.
  for (const folder of ['/assets/', '/ui/' + 'a'.repeat(64) + '/']) {
    const font = await send(folder + 'heebo-hebrew.woff2');
    assert.equal(font.status, 200);
    assert.equal(font.headers['content-type'], 'font/woff2');
    assert.equal(font.headers['cache-control'], 'max-age=604800');
  }
  assert.match(portal.headers['content-security-policy'], /font-src 'self'/);
  assert.equal((await send('/assets/manage.js')).status, 401);
  const reader = await send('/portal-json.js');
  assert.equal(reader.status, 200);
  assert.equal(typeof (await import('data:text/javascript,' + encodeURIComponent(reader.body))).readJson, 'function');
  const sessionModule = await send('/portal-session.js');
  assert.equal(sessionModule.status, 200);
  assert.match(sessionModule.headers['content-type'], /^text\/javascript/);
  assert.match(sessionModule.body, /export function createPortalSession/);
  assert.match((await send('/portal.js')).body, /from '\/portal-session\.js'/);
  const remoteModule = await send('/remote-desktop.js');
  assert.match(remoteModule.headers['content-type'], /^text\/javascript/);
  assert.match(remoteModule.body, /export function createRemoteDesktop/);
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
  assert.deepEqual(
    JSON.parse((await send('/api/v1/status', { headers: withSession(session) })).body).apps.map(app => app.id),
    ['camera', 'switcher', 'climate'],
  );
  assert.equal((await send('/apps/dreame/', { headers: withSession(session) })).status, 403);
  // Entry aliases are authorized locally, keep the query and never contact an engine.
  const beforeAliases = calls.length;
  for (const [alias, expected] of [
    ['/apps/climate?view=compact', '/apps/climate/?view=compact'],
    ['/apps/camera?day=2026-12-09', '/apps/camera/cameras/?day=2026-12-09'],
    ['/apps/camera/', '/apps/camera/cameras/'],
    ['/apps/camera/cameras', '/apps/camera/cameras/'],
    ['/apps/camera/cameras/recordings?day=2026-12-09', '/apps/camera/cameras/recordings/?day=2026-12-09'],
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await send(alias, { method, headers: withSession(session) });
      assert.equal(response.status, 302);
      assert.equal(response.headers.location, expected);
    }
  }
  assert.equal((await send('/apps/dreame', { headers: withSession(session) })).status, 403);
  assert.equal((await send('/apps/unknown', { headers: withSession(session) })).status, 403);
  assert.equal((await send('/apps/camera', { method: 'POST', headers: withSession(session), body: '{}' })).status, 403);
  assert.equal((await send('/apps/camera')).status, 401);
  assert.equal(calls.length, beforeAliases);
  assert.equal((await send('/apps/switcher/api/backup', { headers: withSession(session) })).status, 403);
  assert.equal(
    (await send('/apps/switcher/api/devices/%252e%252e/state', { headers: withSession(session) })).status,
    403,
  );
  assert.equal((await send(app, { method: 'POST', headers: withSession(session), body: '{}' })).status, 403);
  const control = await login(operator);
  // A refusal inside a granted application says whether another role or only the
  // home computer could do it. Outside a granted application it stays generic.
  const refused = async (path, method, cookie) => {
    const response = await send(path, {
      method,
      headers: withSession(cookie),
      ...(method !== 'GET' && { body: '{}' }),
    });
    assert.equal(response.status, 403, path);
    assert.equal(
      response.headers['x-homehub-dispatch'],
      'none',
      'the gateway refused this before any application saw it',
    );
    return JSON.parse(response.body);
  };
  assert.deepEqual(await refused(app, 'POST', session), { error: 'Forbidden', reason: 'viewOnly' });
  assert.deepEqual(await refused('/apps/switcher/api/schema', 'GET', control), {
    error: 'Forbidden',
    reason: 'homeOnly',
  });
  assert.deepEqual(await refused('/apps/climate/api/backup', 'GET', control), { error: 'Forbidden' });
  // "Nothing was sent" is said by whoever refused. The gateway repeats it for an
  // application and never says it about an answer that came back from one.
  for (const [dispatch, expected] of [
    ['none', 'none'],
    ['unmarked', undefined],
    ['sent', undefined],
  ]) {
    const before = calls.length;
    const response = await send(app + '?dispatch=' + dispatch, {
      method: 'POST',
      headers: withSession(control),
      body: '{}',
    });
    assert.deepEqual(
      [response.status, response.headers['x-homehub-dispatch'], calls.length - before],
      [409, expected, 1],
      dispatch,
    );
  }
  assert.equal((await send('/api/v1/status')).headers['x-homehub-dispatch'], 'none');
  // The gateway names every action and tells the application the name. A browser cannot choose it.
  const forged = '0'.repeat(32);
  const known = activity.length;
  const named = await send(app, {
    method: 'POST',
    headers: { ...withSession(control), 'X-HomeHub-Request': forged },
    body: '{}',
  });
  const issued = named.headers['x-homehub-request'];
  assert.match(issued, /^[a-f0-9]{32}$/);
  assert.notEqual(issued, forged);
  assert.equal(calls.at(-1).headers['x-homehub-request'], issued);
  const denied = await send(app, { method: 'POST', headers: withSession(session), body: '{}' });
  assert.deepEqual(
    activity.slice(known).map(({ ms, ...entry }) => entry),
    [
      { request: issued, action: 'POST /apps/switcher/api/devices/:id/power', level: 'info', code: 'http200' },
      {
        request: denied.headers['x-homehub-request'],
        action: 'POST /apps/switcher/api/devices/:id/power',
        level: 'warn',
        code: 'http403',
      },
    ],
  );
  const read = await send('/apps/switcher/', { headers: { ...withSession(control), 'X-HomeHub-Request': forged } });
  assert.equal(read.headers['x-homehub-request'], undefined);
  assert.equal(calls.at(-1).headers['x-homehub-request'], undefined);
  // Every mounted page learns whether to offer its controls. The hint never
  // grants anything: the refusals above and below come from the allowlist.
  for (const [cookie, role, pages] of [
    [session, 'view', ['/apps/camera/cameras/', '/apps/climate/', '/apps/switcher/']],
    [control, 'control', ['/apps/camera/cameras/', '/apps/dreame/', '/apps/switcher/']],
  ]) {
    for (const path of pages) {
      const page = await send(path, { headers: withSession(cookie) });
      assert.equal(page.status, 200, path);
      assert.deepEqual(
        page.body.match(/<meta name="homehub-gateway-role" content="[^"]*">/g),
        ['<meta name="homehub-gateway-role" content="' + role + '">'],
        path,
      );
    }
  }
  const cameraMount = '/apps/camera';
  const cameraApi = '/api/devices/' + 'a'.repeat(24);
  const archiveSession = await send(
    cameraMount + cameraApi + '/session?view=12345678-1234-1234-1234-123456789abc&mode=archive',
    { headers: withSession(session), streaming: true, signal: AbortSignal.timeout(5000) },
  );
  assert.equal(
    archiveSession.statusCode,
    200,
    'the archive review can read the lease acknowledgement before any media bytes',
  );
  archiveSession.destroy();
  await archiveSessionReleased.promise;
  const thumbnail = cameraMount + cameraApi + '/event-image?ref=' + 'c'.repeat(64);
  assert.equal(
    (await send(thumbnail, { headers: withSession(session) })).status,
    200,
    'event thumbnails follow the event list',
  );
  assert.equal(calls.at(-1).url, thumbnail.slice(cameraMount.length));
  assert.equal((await send(thumbnail)).status, 401);
  assert.equal((await send(thumbnail, { method: 'POST', headers: withSession(control), body: '{}' })).status, 403);
  const recordingApi = '/api/live-recordings/' + 'a'.repeat(24);
  const downloadPath = '/api/live-recordings/download/12345678-1234-1234-1234-123456789abc';
  for (const [path, method, action] of [
    [cameraApi + '/quality', 'POST', 'quality'],
    [cameraApi + '/step', 'POST', 'step'],
    [cameraApi + '/talk', 'POST', 'talk'],
    [cameraApi + '/power', 'GET'],
    [cameraApi + '/power', 'POST', 'power'],
    ...['start', 'stop', 'status', 'ticket', 'release'].map(verb => [
      recordingApi + '/' + verb,
      'POST',
      'live-recording',
    ]),
    ...['locate', 'catalog-warmup', 'catalog-live'].map(verb => [cameraApi + '/' + verb, 'POST', verb]),
    ['/api/xiaomi-account', 'GET'],
    ['/api/xiaomi-account/signin', 'POST', 'xiaomi-account'],
    [downloadPath, 'GET'],
  ]) {
    const headers = cookie => ({ ...withSession(cookie), ...(action && { 'X-Camera-Action': action }) });
    const body = method === 'POST' ? '{}' : undefined;
    const before = calls.length;
    assert.equal((await send(cameraMount + path, { method, headers: headers(session), body })).status, 403, path);
    assert.equal(
      (
        await send(cameraMount + path, {
          method,
          headers: { ...headers(control), Origin: 'https://other.local' },
          body,
        })
      ).status,
      403,
      path,
    );
    assert.equal((await send(cameraMount + path, { method, body })).status, method === 'POST' ? 403 : 401, path);
    assert.equal(calls.length, before);
    assert.equal((await send(cameraMount + path, { method, headers: headers(control), body })).status, 200, path);
    assert.equal(calls.at(-1).url, path);
    assert.equal(calls.at(-1).method, method);
    assert.equal(calls.at(-1).headers['x-camera-action'], action);
    assert.equal(calls.at(-1).headers.origin, local);
  }
  for (const [path, method] of [
    [cameraApi + '/talk', 'GET'],
    [cameraApi + '/quality', 'GET'],
    [cameraApi + '/power/1', 'POST'],
    [recordingApi + '/release', 'GET'],
    [downloadPath + '/extra', 'GET'],
    ['/api/xiaomi-account/saved/not-an-id', 'DELETE'],
    ['/api/devices/not-an-id/power', 'POST'],
  ]) {
    const before = calls.length;
    assert.equal(
      (
        await send(cameraMount + path, {
          method,
          headers: withSession(control),
          body: method === 'POST' ? '{}' : undefined,
        })
      ).status,
      403,
      path,
    );
    assert.equal(calls.length, before);
  }
  // Selection changes the engine's active worker and persisted device. Only
  // control accounts with Dreame access may select an existing device.
  const selection = '/apps/dreame/api/v1/device';
  const body = JSON.stringify({ id: 'a8ca7f58-93e9-40af-b467-995639bba9b8' });
  const readOnly = await login(await access.update('set', 'dreame-view', 'view', 'dreame'));
  assert.equal((await send(selection, { method: 'POST', headers: withSession(readOnly), body })).status, 403);
  assert.equal(
    (
      await send(selection, {
        method: 'POST',
        headers: { ...withSession(control), Origin: 'https://other.local' },
        body,
      })
    ).status,
    403,
  );
  assert.equal((await send(selection, { method: 'GET', headers: withSession(control) })).status, 403);
  for (const [path, status] of [
    ['/apps/dreame/api/v1/login', 200],
    ['/apps/dreame/api/v1/logout', 200],
    ['/apps/dreame/api/v1/device/extra', 403],
  ]) {
    assert.equal((await send(path, { method: 'POST', headers: withSession(control), body })).status, status);
    assert.equal((await send(path, { method: 'POST', headers: withSession(session), body })).status, 403);
  }
  assert.equal(
    (
      await send(selection, {
        method: 'POST',
        headers: { ...withSession(control), 'X-Dreame-CSRF': 'csrf-proof' },
        body,
      })
    ).status,
    200,
  );
  assert.equal(calls.at(-1).url, '/api/v1/device');
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).headers['x-dreame-csrf'], 'csrf-proof');
  // Match the two Rust routes, not an unrestricted device/map subtree.
  const mapBase = '/apps/dreame/api/v1/devices/a8ca7f58-93e9-40af-b467-995639bba9b8/maps/7/';
  for (const endpoint of ['exclusion-plans', 'exclusion-run']) {
    const path = mapBase + endpoint;
    const before = calls.length;
    assert.equal((await send(path)).status, 401);
    assert.equal((await send(path, { headers: withSession(session) })).status, 403);
    assert.equal((await send(path, { method: 'POST', headers: withSession(readOnly), body: '{}' })).status, 403);
    assert.equal(
      (
        await send(path, {
          method: 'POST',
          headers: { ...withSession(control), Origin: 'https://other.local' },
          body: '{}',
        })
      ).status,
      403,
    );
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      assert.equal((await send(path, { method, headers: withSession(control), body: '{}' })).status, 403);
    }
    for (const invalid of [
      path + '/extra',
      path.replace('a8ca7f58-93e9-40af-b467-995639bba9b8', 'invalid'),
      path.replace('/maps/7/', '/maps/not-a-floor/'),
      path.replace('/maps/7/', '/maps/12345678901234567890/'),
      path.replace('/maps/7/', '/maps/9223372036854775808/'),
      path.replace('/maps/7/', '/maps/-9223372036854775809/'),
    ]) {
      assert.equal((await send(invalid, { headers: withSession(control) })).status, 403);
    }
    assert.equal(calls.length, before);
    for (const cookie of [readOnly, control]) {
      const response = await send(path, { headers: withSession(cookie) });
      assert.equal(response.status, 200);
      assert.equal(calls.at(-1).url, path.slice('/apps/dreame'.length));
      assert.equal(calls.at(-1).method, 'GET');
      assert.deepEqual(
        JSON.parse(response.body),
        endpoint === 'exclusion-run' ? { phase: 'idle', restriction: 'inactive', levelOverrides: true } : [],
      );
    }
    assert.equal((await send(path, { method: 'HEAD', headers: withSession(readOnly) })).status, 200);
    assert.equal((await send(path, { method: 'POST', headers: withSession(control), body: '{}' })).status, 403);
    assert.equal(calls.at(-1).url, path.slice('/apps/dreame'.length));
    const posted = await send(path, {
      method: 'POST',
      headers: {
        ...withSession(control),
        'X-Dreame-CSRF': 'csrf-proof',
        Cookie: control + '; __Secure-hh-dreame_local=fixture_session',
      },
      body: '{}',
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(
      JSON.parse(posted.body),
      endpoint === 'exclusion-run'
        ? { phase: 'preparing', restriction: 'unknown', levelOverrides: true }
        : { saved: [], preview: null },
    );
    assert.equal(calls.at(-1).headers.cookie, 'dreame_local=fixture_session');
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(calls.at(-1).headers['x-dreame-csrf'], 'csrf-proof');
    assert.equal(calls.at(-1).headers.origin, local);
  }
  const acknowledge = mapBase.split('/maps/')[0] + '/attention/2fa90ea6-9657-41b2-b659-51f609290e1d/acknowledge';
  const beforeAcknowledge = calls.length;
  assert.equal(
    (await send(acknowledge, { method: 'POST', headers: { Origin: settings.origin }, body: '{}' })).status,
    401,
  );
  assert.equal((await send(acknowledge, { method: 'POST', headers: withSession(readOnly), body: '{}' })).status, 403);
  assert.equal((await send(acknowledge, { headers: withSession(control) })).status, 403);
  assert.equal(
    (
      await send(acknowledge.replace('/acknowledge', '/unknown'), {
        method: 'POST',
        headers: withSession(control),
        body: '{}',
      })
    ).status,
    403,
  );
  assert.equal(calls.length, beforeAcknowledge);
  assert.equal(
    (
      await send(acknowledge, {
        method: 'POST',
        headers: { ...withSession(control), 'X-Dreame-CSRF': 'csrf-proof' },
        body: '{}',
      })
    ).status,
    200,
  );
  assert.equal(calls.at(-1).url, acknowledge.slice('/apps/dreame'.length));
  assert.equal(calls.at(-1).headers['x-dreame-csrf'], 'csrf-proof');
  // A voice pack is the only large file that a page sends. Only whoever controls the robot may send one.
  const voice = mapBase.split('/maps/')[0] + '/voice';
  assert.equal((await send(voice, { headers: withSession(control) })).status, 200);
  assert.equal((await send(voice, { headers: withSession(readOnly) })).status, 403);
  const pack = JSON.stringify({ file: 'x'.repeat(600 * 1024) });
  const post = (path, session, body) => send(path, { method: 'POST', headers: withSession(session), body });
  assert.deepEqual(JSON.parse((await post(voice + '/custom', control, pack)).body), { received: pack.length });
  assert.equal((await post(voice + '/custom', readOnly, '{}')).status, 403);
  assert.equal((await post(voice + '/official', control, '{}')).status, 200);
  const beforeRefusals = calls.length;
  // The size is refused as announced, before the file itself is sent.
  const announce = (path, length) =>
    new Promise((resolve, reject) => {
      const headers = { ...withSession(control), 'Content-Length': length };
      const req = request(settings.origin + path, { ca, family: 4, agent: false, method: 'POST', headers }, res => {
        resolve(res.statusCode);
        req.destroy();
      });
      req.on('error', reject);
      req.flushHeaders();
    });
  assert.equal(await announce(voice + '/official', 512 * 1024 + 1), 413);
  assert.equal(await announce(voice + '/custom', 16 * 1024 * 1024 + 1), 413);
  assert.equal(calls.length, beforeRefusals);
  const css = await send('/apps/dreame/assets/dreame.css', { headers: withSession(readOnly) });
  assert.equal(css.status, 200);
  const font = new URL(/url\(([^)]+)\)/.exec(css.body)[1], 'https://localhost/apps/dreame/assets/dreame.css').pathname;
  const typeface = await send(font, { headers: withSession(control) });
  assert.equal(typeface.status, 200);
  assert.equal(typeface.headers['cache-control'], 'max-age=604800');
  assert.equal(css.headers['cache-control'], 'no-store');
  assert.equal(
    (await send('/assets/heebo-hebrew-wght-normal-BPH8bhzJ.woff2', { headers: withSession(control) })).status,
    403,
  );
  const photoPath = '/api/v1/obstacles/a8ca7f58-93e9-40af-b467-995639bba9b8/photo';
  const photo = await send('/apps/dreame' + photoPath, { headers: withSession(readOnly) });
  assert.equal(photo.status, 200);
  assert.equal(photo.headers['content-type'], 'image/jpeg');
  assert.equal(photo.body, 'fixture-photo');
  assert.equal((await send('/apps/dreame' + photoPath, { headers: withSession(session) })).status, 403);
  assert.equal((await send('/apps/dreame' + photoPath)).status, 401);
  assert.equal((await send(photoPath, { headers: withSession(control) })).status, 403);
  await access.update('revoke', 'dreame-view');
  assert.equal((await send(mapBase + 'exclusion-run', { headers: withSession(readOnly) })).status, 401);
  assert.equal((await send('/apps/climate/api/diagnostics', { headers: withSession(session) })).status, 403);
  calls.length = 0;
  assert.equal(
    (
      await send(app, {
        method: 'POST',
        headers: { ...withSession(control), Origin: 'https://other.local' },
        body: '{}',
      })
    ).status,
    403,
  );
  assert.equal(calls.length, 0);
  upstreamAvailable = false;
  assert.equal((await send('/apps/climate/', { headers: withSession(session) })).status, 503);
  assert.equal(calls.length, 0);
  upstreamAvailable = true;
  assert.equal(
    (
      await send(app, {
        method: 'POST',
        headers: { ...withSession(control), Authorization: 'Bearer discard' },
        body: '{}',
      })
    ).status,
    200,
  );
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers.origin, local);
  const html = await send('/apps/climate/', { headers: withSession(session) });
  assert.match(html.body, /href="\.\/assets\/app\.js"/);
  assert.deepEqual(html.headers['set-cookie'], [
    '__Secure-hh-tadiran_climate_session=abc_123; Path=/apps/climate/; Secure; HttpOnly; SameSite=Strict',
  ]);
  for (const [mount, path, name, value, authorized] of [
    ['climate', '/api/overview', 'tadiran_climate_session', 'abc_123', session],
    ['lighting', '/api/lighting/overview', 'yeelight_diagnostics', 'lighting_2', control],
    ['aircare', '/api/devices?viewing=first', 'homehub_aircare', 'air_3', control],
  ]) {
    const endpoint = '/apps/' + mount + path;
    calls.length = 0;
    assert.equal((await send(endpoint)).status, 401);
    assert.equal(calls.length, 0);
    const read = await send(endpoint, { headers: withSession(authorized) });
    assert.equal(read.status, 200);
    const scoped = '__Secure-hh-' + name;
    assert.deepEqual(read.headers['set-cookie'], [
      scoped + '=' + value + '; Path=/apps/' + mount + '/; Secure; HttpOnly; SameSite=Strict',
    ]);
    assert.deepEqual(
      calls.map(call => [call.url, call.headers.cookie]),
      [
        ['/', undefined],
        [path, name + '=' + value],
      ],
    );
    calls.length = 0;
    const stale = await send(endpoint, { headers: withSession(authorized + '; ' + scoped + '=old') });
    assert.equal(stale.status, 200);
    assert.deepEqual(
      calls.map(call => [call.url, call.headers.cookie]),
      [
        [path, name + '=old'],
        ['/', undefined],
        [path, name + '=' + value],
      ],
    );
  }
  calls.length = 0;
  assert.equal(
    (
      await send('/apps/lighting/api/lighting/devices/fixture/state', {
        method: 'PATCH',
        headers: withSession(control + '; __Secure-hh-yeelight_diagnostics=old'),
        body: '{}',
      })
    ).status,
    401,
  );
  assert.deepEqual(
    calls.map(call => [call.method, call.url]),
    [['PATCH', '/api/lighting/devices/fixture/state']],
  );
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
  const playerRate = await send(`${media}?speed=1`, { headers: withSession(session) });
  assert.equal(
    playerRate.headers['x-camera-rate-mode'],
    'client',
    'the remote player can change speed without reloading',
  );
  const stream = await send('/apps/switcher/api/events', { streaming: true, headers: withSession(session) });
  const [chunk] = await once(stream, 'data');
  assert.match(chunk.toString(), /data: update/);
  badHandshake = true;
  const rejectedHandshake = await new Promise((resolve, reject) => {
    const req = request(settings.origin + '/apps/camera/stream?id=' + '0'.repeat(24), {
      ca,
      family: 4,
      agent: false,
      headers: {
        ...withSession(session),
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rejectedHandshake, 502);
  badHandshake = false;
  const websocket = await new Promise((resolve, reject) => {
    const req = request(settings.origin + '/apps/camera/stream?id=' + '0'.repeat(24), {
      ca,
      family: 4,
      agent: false,
      headers: {
        ...withSession(session),
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (_response, socket) => {
      socket.on('error', reject);
      resolve(socket);
    });
    req.on('response', res => reject(new Error('Expected upgrade, received ' + res.statusCode)));
    req.on('error', reject);
    req.end();
  });
  stream.on('error', () => {});
  const closed = Promise.all([new Promise(resolve => stream.once('close', resolve)), once(websocket, 'close')]);
  await access.update('revoke', 'viewer');
  await closed;
  assert.equal((await send('/api/v1/status', { headers: withSession(session) })).status, 401);
  // Lowering a role ends what the account already has open, and logging out does the same.
  {
    const open = async cookie => {
      const events = await send('/apps/switcher/api/events', { streaming: true, headers: withSession(cookie) });
      events.on('error', () => {});
      await once(events, 'data');
      // Wrapped, so that awaiting `open` waits for the stream to open and not to close.
      return { closed: new Promise(resolve => events.once('close', resolve)) };
    };
    const commanding = await login(await access.update('set', 'changing', 'control', 'switcher'));
    assert.equal((await send(app, { method: 'POST', headers: withSession(commanding), body: '{}' })).status, 200);
    const loweredStream = await open(commanding);
    const lowered = await access.update('set', 'changing', 'view', 'switcher');
    await loweredStream.closed;
    const forwarded = calls.length;
    assert.equal((await send(app, { method: 'POST', headers: withSession(commanding), body: '{}' })).status, 401);
    const viewing = await login(lowered);
    assert.deepEqual(JSON.parse((await send('/api/v1/status', { headers: withSession(viewing) })).body).role, 'view');
    const refusedWrite = await send(app, { method: 'POST', headers: withSession(viewing), body: '{}' });
    assert.deepEqual(
      [refusedWrite.status, JSON.parse(refusedWrite.body)],
      [403, { error: 'Forbidden', reason: 'viewOnly' }],
    );
    assert.equal(calls.length, forwarded, 'neither the old session nor the lowered one reached the application');
    const signedOutStream = await open(viewing);
    assert.equal(
      (
        await send('/logout', {
          method: 'POST',
          headers: { ...withSession(viewing), 'X-HomeHub-LAN': 'portal' },
          body: '{}',
        })
      ).status,
      200,
    );
    await signedOutStream.closed;
    assert.equal((await send('/api/v1/status', { headers: withSession(viewing) })).status, 401);
    await access.update('revoke', 'changing');
  }
  const database = await fs.readFile(join(directory, 'lan-accounts.json'), 'utf8');
  assert.equal(database.includes(operator.accessKey), false);
});

test(
  'Gateway fences pending proxy work across listener shutdown, including remembered WebSockets',
  { timeout: 10000 },
  async t => {
    let gateway, access, upstream;
    const peers = new Set();
    const directory = await testWorkspace(t, 'gateway-pending', () => {
      access?.shutdown();
      gateway?.closeAllConnections();
      gateway?.close();
      for (const peer of peers) peer.destroy();
      upstream?.closeAllConnections();
      upstream?.close();
    });
    const ca = await testCertificate(directory);
    access = await gatewayAccess(directory);
    const account = await access.update('set', 'pending', 'control', 'camera,switcher');
    let dispatches = 0;
    upstream = createServer((_req, res) => {
      dispatches++;
      res.end('{}');
    });
    upstream.on('upgrade', (req, socket) => {
      dispatches++;
      peers.add(socket);
      socket.once('close', () => peers.delete(socket));
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      );
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const local = 'http://127.0.0.1:' + upstream.address().port;
    const settings = {
      address: '127.0.0.1',
      hostname: 'localhost',
      port: 0,
      origin: '',
      homeOrigin: local,
      accepts: peer => peer === '127.0.0.1',
    };
    const pending = [];
    let entered;
    const bothEntered = new Promise(resolve => {
      entered = resolve;
    });
    gateway = await listenGateway(settings, directory, access, {
      target: () =>
        new Promise(resolve => {
          pending.push(() => resolve(local));
          if (pending.length === 2) entered();
        }),
      status: () => [],
    });
    settings.origin = 'https://localhost:' + gateway.address().port;
    const binding = gatewayBinding(settings);
    const token = await access.login(account.name, account.accessKey, '127.0.0.1', binding, true);
    const headers = { Cookie: '__Host-homehub-lan=' + token, Origin: settings.origin };
    function attempt(path, options) {
      return new Promise(resolve => {
        const req = request(settings.origin + path, { ca, family: 4, agent: false, ...options }, res => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('upgrade', (_res, socket) => {
          socket.destroy();
          resolve(101);
        });
        req.on('error', error => resolve(error.code));
        req.end(options.body);
      });
    }
    const http = attempt('/apps/switcher/api/devices/012345/power', {
      method: 'POST',
      body: '{}',
      headers: {
        ...headers,
        'Content-Length': '2',
        'Content-Type': 'application/json',
      },
    });
    const ws = attempt('/apps/camera/stream', {
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    await bothEntered;
    // The production host calls shutdown before closing the listener. In particular,
    // Node's closeAllConnections does not own sockets that have been upgraded.
    access.shutdown();
    gateway.close();
    gateway.closeAllConnections();
    for (const release of pending) release();
    const outcomes = await Promise.all([http, ws]);
    assert.deepEqual(outcomes, ['ECONNRESET', 'ECONNRESET']);
    assert.equal(dispatches, 0);
    assert.ok(
      access.current({ headers: { cookie: headers.Cookie }, socket: { remoteAddress: '127.0.0.1' } }, binding),
      'listener shutdown must preserve the remembered grant for a later listener',
    );
  },
);

test('Cloud build contains only public assets and rejects unsafe configuration without replacing its output', async t => {
  const folder = await testWorkspace(t, 'cloud-build');
  const config = join(folder, 'config.json');
  const value = { cloudOrigin: 'https://homehub.example.test', gatewayOrigin: 'https://lan.example.test:38739' };
  await fs.writeFile(config, JSON.stringify(value));
  const output = await buildCloudWeb(config, folder);
  assert.deepEqual(
    (await fs.readdir(output)).sort(),
    [
      '_headers',
      'connection-paths.js',
      'favicon.svg',
      'heebo-hebrew.woff2',
      'heebo-latin.woff2',
      'homehub-192.png',
      'homehub-512.png',
      'homehub.webmanifest',
      'index.html',
      'remote-desktop.js',
      'site-config.js',
      'site.css',
      'site.js',
    ].sort(),
  );
  const headers = await fs.readFile(join(output, '_headers'), 'utf8');
  assert.match(headers, /^ {2}Strict-Transport-Security: max-age=31536000$/m);
  assert.match(headers, /frame-src https:\/\/lan\.example\.test:38739;/);
  assert.match(headers, /frame-ancestors 'none'/);
  const original = await fs.readFile(join(output, 'site-config.js'), 'utf8');
  for (const gatewayOrigin of [
    'http://lan.example.test:38739',
    'https://other.example.org:38739',
    'https://lan.example.test:38738',
    'https://homehub.example.test:38739',
    'https://lan.example.test:443',
    'https://lan.example.test:38739/x',
  ]) {
    await fs.writeFile(config, JSON.stringify({ ...value, gatewayOrigin }));
    await assert.rejects(buildCloudWeb(config, folder));
    assert.equal(await fs.readFile(join(output, 'site-config.js'), 'utf8'), original);
  }
  await fs.writeFile(config, JSON.stringify({ ...value, gatewayOrigin: 'https://lan.example.test:38740' }));
  assert.equal(await buildCloudWeb(config, folder), output);
  assert.match(await fs.readFile(join(output, 'site-config.js'), 'utf8'), /38740/);
  assert.deepEqual((await fs.readdir(folder)).sort(), ['config.json', 'dist']);
});

test('Cloud framing is opt-in, bound to one sibling origin and does not authorize cross-origin API calls', async t => {
  const cloudOrigin = 'https://homehub.example.test';
  const config = {
    enabled: true,
    address: '192.168.1.20',
    hostname: 'lan.example.test',
    port: 38739,
    subnets: ['192.168.1.0/24'],
  };
  assert.equal(gatewaySettings(config).cloudOrigin, undefined);
  assert.equal(gatewaySettings({ ...config, cloudOrigin }).cloudOrigin, cloudOrigin);
  assert.throws(() => gatewaySettings({ ...config, cloudOrigin: 'https://evil.example.org' }));
  assert.throws(() => cloudOrigins('https://homehub.example.test/path', 'https://lan.example.test:38739'));
  assert.equal(
    cloudFramePolicy("default-src 'self'; frame-ancestors 'none'", undefined),
    "default-src 'self'; frame-ancestors 'none'",
  );
  assert.equal(
    cloudFramePolicy("default-src 'self'; frame-ancestors 'none'", cloudOrigin),
    "default-src 'self'; frame-ancestors 'self' " + cloudOrigin,
  );
  const origin = 'https://lan.example.test:38739';
  const frame = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };
  const card = '?homeShortcut=front&shortcutParent=' + encodeURIComponent(origin);
  assert.equal(isCameraCard({ id: 'camera', search: card }, frame, origin), true);
  for (const [id, search, headers] of [
    ['aircare', card, frame],
    ['camera', '', frame],
    ['camera', card + '&homeShortcut=back', frame],
    ['camera', card.replace('lan', 'other'), frame],
    ['camera', card, { ...frame, 'sec-fetch-dest': 'document' }],
    ['camera', card, { ...frame, 'sec-fetch-site': 'cross-site' }],
  ])
    assert.equal(isCameraCard({ id, search }, headers, origin), false, id + search);
  let gateway, access, upstream;
  const dir = await testWorkspace(t, 'cloud-gateway', () => {
    access?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    upstream?.closeAllConnections();
    upstream?.close();
  });
  const ca = await testCertificate(dir);
  access = await gatewayAccess(dir);
  const account = await access.update('set', 'viewer', 'view', 'climate');
  upstream = createServer((req, res) =>
    res
      .writeHead(200, {
        'Content-Type': 'text/html',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
      })
      .end('<p>local app</p>'),
  );
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port;
  const settings = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port: 0,
    origin: '',
    homeOrigin: local,
    cloudOrigin,
    accepts: peer => peer === '127.0.0.1',
  };
  gateway = await listenGateway(settings, dir, access, { target: () => local, status: () => [] });
  settings.origin = 'https://localhost:' + gateway.address().port;
  const send = (path, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const req = request(
        settings.origin + path,
        {
          ca,
          family: 4,
          agent: false,
          method: body ? 'POST' : 'GET',
          headers: {
            ...headers,
            ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
          },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () =>
            resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  const entry = {
    'Sec-Fetch-Site': 'same-site',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'iframe',
    Referer: cloudOrigin + '/',
  };
  const portal = await send('/', entry);
  assert.equal(portal.code, 200);
  assert.match(portal.body, /name="homehub-cloud-origin"/);
  assert.equal(portal.headers['x-frame-options'], undefined);
  assert.match(portal.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/homehub\.example\.test/);
  assert.equal((await send('/', { ...entry, 'Sec-Fetch-Dest': 'document' })).code, 200);
  assert.equal((await send('/', { ...entry, Referer: 'https://evil.example.test/' })).code, 403);
  assert.equal((await send('/api/v1/status', entry)).code, 403);
  assert.equal(
    (
      await send(
        '/session',
        { ...entry, Origin: cloudOrigin, 'X-HomeHub-LAN': 'portal' },
        JSON.stringify({ name: account.name, key: account.accessKey }),
      )
    ).code,
    403,
  );
  const logged = await send(
    '/session',
    { Origin: settings.origin, 'Sec-Fetch-Site': 'same-origin', 'X-HomeHub-LAN': 'portal' },
    JSON.stringify({ name: account.name, key: account.accessKey }),
  );
  assert.equal(logged.code, 200);
  const Cookie = logged.headers['set-cookie'][0].split(';')[0];
  const app = await send('/apps/climate/', { Cookie, 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(app.code, 200);
  assert.equal(app.headers['x-frame-options'], undefined);
  assert.equal(
    app.headers['content-security-policy'],
    "default-src 'self'; script-src 'self'; frame-ancestors 'self' " + cloudOrigin,
  );
  assert.equal((await send('/apps/climate/', { ...entry, Cookie })).code, 403);
});

// Runs the exact modules of cloud-web with a fake DOM, fake timers, fake fetch and fake permissions.
// `queued` preloads probe replies per path ('ok', an HTTP status, or a reply function) for a page
// that connects by itself while it loads.
async function loadCloudSite({
  origin = 'https://homehub.example.test',
  search = '',
  stored = {},
  permissions = {},
  blocked = false,
  queued = {},
  userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  preferredOrder,
  localHome = 'http://127.0.0.1:38732/',
  gateways = {
    local: 'https://lan.example.test:38739',
    remote: 'https://remote.example.test:38739',
  },
} = {}) {
  const modules = await Promise.all(
    ['connection-paths.js', 'site.js'].map(name =>
      fs.readFile(new URL('../cloud-web/' + name, import.meta.url), 'utf8'),
    ),
  );
  // One script in place of the modules: what they import from each other is already in its scope.
  const code = modules
    .map(module => module.replace(/^import (?:\{[^}]*\}) from '[^']*';$/gm, '').replace(/^export /gm, ''))
    .join('\n');
  const timers = new Map();
  let nextTimer = 0;
  const calls = [];
  const replies = { local: [], remote: [] };
  const phases = [];
  const element = (id, hidden = false) => ({
    id,
    hidden,
    disabled: id === 'connect',
    textContent: '',
    attributes: {},
    listeners: {},
    children: [],
    dataset: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      if (name === 'data-phase') phases.push(String(value));
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
    focus() {
      env.document.activeElement = this;
    },
    contains: () => false,
    replaceChildren(...items) {
      this.children = items;
    },
    append(...items) {
      this.children.push(...items);
    },
    click() {
      return this.listeners.click?.();
    },
  });
  const placeholderFrom = () => ({
    hidden: true,
    replaceWith(next) {
      assert.equal(elements.gateway, this);
      elements.gateway = next;
    },
  });
  const frameFrom = () => ({
    ...placeholderFrom(),
    contentWindow: {},
    cloneNode() {
      return frameFrom();
    },
    setAttribute(name, value) {
      this[name] = value;
    },
    replaceWith(next) {
      assert.equal(elements.gateway, this);
      elements.gateway = next;
    },
    focus() {
      this.focused = true;
    },
  });
  const ids = [
    'homehub-shell',
    'connect',
    'connection-header',
    'direct',
    'welcome',
    'status',
    'starting-text',
    'starting-cancel',
    'diagnostics',
    'diagnostic-list',
    'local-home',
    'local-home-link',
    'tailscale-help',
    'open-tailscale',
    'try-other',
    'path-badge',
    'path-label',
    'path-note',
    'path-menu',
    'menu-switch',
    'menu-reconnect',
    'menu-direct',
    'via-auto',
    'via-remote-first',
    'via-local-first',
    'via-local',
    'via-remote',
    'via-note',
    'lost-banner',
    'lost-text',
    'lost-reconnect',
    'lost-switch',
  ];
  const initiallyHidden = [
    'direct',
    'diagnostics',
    'local-home',
    'tailscale-help',
    'try-other',
    'path-badge',
    'path-note',
    'path-menu',
    'via-note',
    'lost-banner',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, element(id, initiallyHidden.includes(id))]));
  elements['homehub-shell'].attributes['data-phase'] = 'starting';
  elements.gateway = placeholderFrom();
  elements['gateway-template'] = { content: { firstElementChild: frameFrom() } };
  const storage = new Map(Object.entries(stored));
  const refuse = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  const window = {
    listeners: {},
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
  };
  const env = {
    elements,
    location: { origin, search },
    userActivation: { isActive: true },
    calls,
    replies,
    storage,
    window,
    timers,
    phases,
    document: {
      activeElement: null,
      visibilityState: 'visible',
      listeners: {},
      querySelector: selector => elements[selector.slice(1)],
      createElement: tag => (tag === 'div' ? placeholderFrom() : element(tag)),
      addEventListener(name, fn) {
        this.listeners[name] = fn;
      },
    },
    /** Run the pending timers of one delay, as if that much time passed. */
    async fire(delay) {
      for (const [id, timer] of [...timers])
        if (timer.delay === delay) {
          timers.delete(id);
          timer.fn();
        }
      await env.settle();
    },
    delays: () => [...timers.values()].map(timer => timer.delay).sort((a, b) => a - b),
    async settle() {
      for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    },
    ready(path, data = { type: 'homehub:gateway-ready', version: 1, path }) {
      window.listeners.message({ origin: gateways[path], source: elements.gateway.contentWindow, data });
    },
    phase: () => elements['homehub-shell'].getAttribute('data-phase'),
    memory: () => JSON.parse(storage.get('homehub.paths') ?? 'null'),
    probes: () => calls.map(call => Object.keys(gateways).find(key => call.url === gateways[key] + '/homehub-probe')),
    /** A probe reply that waits for the test, and rejects like fetch when its request is aborted. */
    pending() {
      const control = {};
      control.reply = options =>
        new Promise((resolve, reject) => {
          control.resolve = resolve;
          control.reject = reject;
          options.signal.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        });
      return control;
    },
  };
  const answer = path => ({ status: 200, ok: true, json: async () => ({ homehub: 1, path }) });
  env.answer = answer;
  for (const [path, list] of Object.entries(queued)) {
    for (const item of list)
      replies[path].push(
        typeof item === 'function'
          ? item
          : item === 'ok'
            ? async () => answer(path)
            : async () => ({ status: item, ok: false, json: async () => ({}) }),
      );
  }
  runInNewContext(code, {
    cloudOrigin: 'https://homehub.example.test',
    gateways: Object.freeze(gateways),
    localHome,
    preferredOrder: Object.freeze(preferredOrder ?? ['local', 'remote'].filter(path => gateways[path])),
    location: env.location,
    connectionLink,
    deviceKind,
    isUserName,
    document: env.document,
    window,
    URL,
    URLSearchParams,
    AbortController,
    localStorage: blocked
      ? { getItem: refuse, setItem: refuse, removeItem: refuse }
      : {
          getItem: key => storage.get(key) ?? null,
          setItem: (key, value) => storage.set(key, String(value)),
          removeItem: key => storage.delete(key),
        },
    navigator: {
      userAgent,
      userActivation: env.userActivation,
      permissions: {
        query: async ({ name }) => {
          if (!(name in permissions)) throw new TypeError('unknown permission');
          await env.permissionGate?.promise;
          return { state: permissions[name] };
        },
      },
    },
    fetch: (url, options) => {
      calls.push({ url, options });
      const path = Object.keys(gateways).find(key => url === gateways[key] + '/homehub-probe');
      const reply = replies[path]?.shift();
      return reply ? reply(options) : Promise.reject(new TypeError('Failed to fetch'));
    },
    setTimeout: (fn, delay) => {
      timers.set(++nextTimer, { fn, delay });
      return nextTimer;
    },
    clearTimeout: id => {
      timers.delete(id);
    },
  });
  await env.settle();
  return env;
}

test('Cloud site probes both gateways together in the site order and frames only the gateway that answered', async () => {
  const site = await loadCloudSite();
  const { elements, calls, replies } = site;
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  assert.deepEqual(site.phases, ['landing'], 'a first visit shows the welcome as soon as the script runs');
  assert.equal(elements.connect.disabled, false);
  assert.equal(elements.direct.href, local + '/');
  assert.equal(elements['via-auto'].textContent, 'אוטומטי (מקומי קודם)');
  assert.equal(calls.length, 0, 'nothing is requested before a click on a first visit');
  replies.remote.push(async () => site.answer('remote'));
  elements.connect.click();
  await site.settle();
  assert.deepEqual(
    calls.map(call => call.url),
    [local + '/homehub-probe', remote + '/homehub-probe'],
  );
  for (const { options } of calls)
    assert.deepEqual(
      [options.credentials, options.mode, options.cache, options.redirect],
      ['omit', 'cors', 'no-store', 'error'],
    );
  const frame = elements.gateway;
  assert.equal(frame.src, remote + '/');
  assert.ok(frame.allow.split('; ').includes('microphone ' + remote));
  assert.ok(!frame.allow.includes(local));
  assert.equal(frame.hidden, true);
  // Only the framed gateway, from its own window, on its own path, may report readiness.
  site.window.listeners.message({
    origin: local,
    source: frame.contentWindow,
    data: { type: 'homehub:gateway-ready', version: 1, path: 'remote' },
  });
  site.window.listeners.message({
    origin: remote,
    source: {},
    data: { type: 'homehub:gateway-ready', version: 1, path: 'remote' },
  });
  site.ready('remote', { type: 'homehub:gateway-ready', version: 1, path: 'local' });
  site.ready('remote', { type: 'homehub:gateway-ready', version: 2, path: 'remote' });
  assert.equal(elements.welcome.hidden, false);
  site.ready('remote');
  assert.equal(site.phase(), 'connected');
  assert.equal(elements.welcome.hidden, true);
  assert.equal(elements['connection-header'].hidden, true);
  assert.equal(frame.hidden, false);
  assert.equal(elements['path-badge'].hidden, false);
  assert.equal(elements['path-label'].textContent, 'מרחוק');
  assert.equal(elements['path-badge'].getAttribute('data-path'), 'remote');
  assert.equal(site.storage.get('homehub.connectedOnce'), 'remote');
  // Each path's last result is kept for this browser; only a path that connected has okAt.
  const memory = site.memory();
  assert.equal(memory.local.result, 'network');
  assert.equal(memory.local.okAt, undefined);
  assert.equal(memory.remote.result, 'ok');
  assert.equal(typeof memory.remote.okAt, 'number');
  assert.equal(elements['menu-direct'].href, remote + '/');
  assert.equal(elements['menu-switch'].hidden, false);
  assert.equal(elements['menu-switch'].textContent, 'מעבר לחיבור המקומי');
  assert.equal(elements['lost-switch'].textContent, 'מעבר לחיבור המקומי');
  await site.fire(4000);
  assert.equal(elements['path-badge'].getAttribute('data-collapsed'), '');
  // Two missed checks in a row are reported; the frame stays and nothing switches by itself.
  await site.fire(30000);
  assert.equal(elements['lost-banner'].hidden, true);
  await site.fire(30000);
  assert.equal(elements['lost-banner'].hidden, false);
  assert.match(elements['lost-text'].textContent, /החיבור מרחוק/);
  assert.equal(elements.gateway, frame);
  assert.equal(calls.filter(call => call.url.startsWith(local)).length, 1);
  replies.remote.push(async () => site.answer('remote'));
  await site.fire(30000);
  assert.equal(elements['lost-banner'].hidden, true);
  // An explicit switch opens a fresh frame on the other path and becomes this device's choice,
  // as "that path first", so the other one remains a fallback on later visits.
  replies.local.push(async () => site.answer('local'));
  elements['path-badge'].click();
  assert.equal(elements['path-menu'].hidden, false);
  elements['menu-switch'].click();
  await site.settle();
  assert.equal(site.storage.get('homehub.via'), 'local-first');
  assert.equal(elements['via-local-first'].getAttribute('aria-checked'), 'true');
  assert.equal(elements['path-note'].hidden, false);
  assert.equal(elements['path-note'].textContent, 'נשמר למכשיר זה: מקומי קודם');
  assert.notEqual(elements.gateway, frame);
  assert.equal(elements.gateway.src, local + '/');
  assert.equal(elements['path-menu'].hidden, true);
  assert.deepEqual(site.probes().slice(-1), ['local'], 'a switch connects to the chosen path only');
  site.ready('local');
  assert.equal(elements['path-label'].textContent, 'מקומי');
  assert.equal(site.storage.get('homehub.connectedOnce'), 'local');
  await site.fire(4000);
  assert.equal(elements['path-note'].hidden, true);
});

test('Cloud site prefers the configured order and waits only briefly for the preferred path', async () => {
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const remoteFirst = { preferredOrder: ['remote', 'local'] };
  // The preferred path answers after the other one, within the grace period: it is used.
  let site = await loadCloudSite(remoteFirst);
  assert.equal(site.elements['via-auto'].textContent, 'אוטומטי (מרחוק קודם)');
  assert.equal(site.elements.direct.href, remote + '/');
  const slow = site.pending();
  site.replies.remote.push(slow.reply);
  site.replies.local.push(async () => site.answer('local'));
  site.elements.connect.click();
  await site.settle();
  assert.deepEqual(site.probes(), ['remote', 'local'], 'both probes go out together, the preferred first');
  assert.equal(site.elements.gateway.src, undefined, 'the other path waits for the preferred one');
  assert.deepEqual(site.delays(), [1500, 6000]);
  slow.resolve(site.answer('remote'));
  await site.settle();
  assert.equal(site.elements.gateway.src, remote + '/');
  assert.deepEqual(site.delays(), [25000], 'the grace period ends with the choice');
  // The preferred path is silent for the grace period: the other path is used, and the
  // cancelled probe leaves no result behind.
  site = await loadCloudSite(remoteFirst);
  const silent = site.pending();
  site.replies.remote.push(silent.reply);
  site.replies.local.push(async () => site.answer('local'));
  site.elements.connect.click();
  await site.settle();
  await site.fire(1500);
  assert.equal(site.elements.gateway.src, local + '/');
  assert.equal(site.memory().remote, undefined);
  assert.equal(site.memory().local.result, 'ok');
  // The preferred path fails: the other one is used at once, without waiting.
  site = await loadCloudSite(remoteFirst);
  site.replies.local.push(async () => site.answer('local'));
  site.elements.connect.click();
  await site.settle();
  assert.equal(site.elements.gateway.src, local + '/');
  assert.ok(!site.delays().includes(1500));
  // A choice saved on this device comes before the site's order.
  site = await loadCloudSite({ ...remoteFirst, stored: { 'homehub.via': 'local-first' } });
  assert.equal(site.elements['via-local-first'].getAttribute('aria-checked'), 'true');
  site.elements.connect.click();
  await site.settle();
  assert.deepEqual(site.probes(), ['local', 'remote']);
});

test('Cloud site explains each failed path, waits for a permission prompt and falls back only on the first connection', async () => {
  const site = await loadCloudSite({ permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' } });
  const { elements, replies } = site;
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const prompt = site.pending();
  replies.local.push(prompt.reply);
  replies.remote.push(async () => ({ status: 403, ok: false, json: async () => ({}) }));
  elements.connect.click();
  await site.settle();
  // A pending permission prompt is not cut short by the normal 1.5 second probe limit.
  assert.ok(site.delays().includes(60000));
  assert.ok(!site.delays().includes(1500));
  assert.match(elements.status.textContent, /אשרו/);
  prompt.reject(new TypeError('Failed to fetch'));
  await site.settle();
  assert.equal(elements.gateway.src, undefined);
  assert.equal(elements.diagnostics.hidden, false);
  const advice = elements['diagnostic-list'].children.map(item => item.textContent);
  assert.equal(advice.length, 2);
  assert.match(advice[0], /^החיבור המקומי: .*HomeHub/);
  assert.match(advice[1], /^החיבור מרחוק: .*המורשים/);
  assert.deepEqual(
    elements['diagnostic-list'].children.map(item => item.children[0].href),
    [local + '/', remote + '/'],
  );
  assert.equal(elements['try-other'].hidden, true, 'both paths were tried');
  // On Windows the failure screen also offers this computer's own HomeHub, as a plain link.
  assert.equal(elements['local-home'].hidden, false);
  assert.equal(elements['local-home-link'].href, 'http://127.0.0.1:38732/');
  assert.equal(elements.connect.textContent, 'התחברות לבית');
  assert.equal(site.memory().remote.result, 'refused');
  // The first connection of a visit continues to the other path when the chosen frame never
  // becomes ready. A permission question on screen is awaited even after the other path answered.
  replies.local.push(async () => site.answer('local'));
  replies.remote.push(
    async () => site.answer('remote'),
    async () => site.answer('remote'),
  );
  elements.connect.click();
  await site.settle();
  assert.equal(elements.diagnostics.hidden, true);
  assert.equal(elements.gateway.src, local + '/');
  const stale = elements.gateway;
  await site.fire(25000);
  assert.equal(elements.gateway.src, remote + '/');
  site.window.listeners.message({
    origin: local,
    source: stale.contentWindow,
    data: { type: 'homehub:gateway-ready', version: 1, path: 'local' },
  });
  assert.equal(elements.welcome.hidden, false);
  site.ready('remote', { type: 'homehub:gateway-ready', version: 1 });
  assert.equal(
    elements.welcome.hidden,
    true,
    'a gateway without the path field is accepted on the path it was opened on',
  );
  // After a connection was established, a reconnection stays on the path asked for.
  replies.remote.push(async () => site.answer('remote'));
  elements['lost-reconnect'].click();
  await site.settle();
  assert.equal(elements.gateway.src, remote + '/');
  await site.fire(25000);
  assert.equal(elements.gateway.src, undefined);
  assert.match(elements['diagnostic-list'].children[0].textContent, /לא נטען בזמן/);
  assert.equal(site.memory().remote.result, 'notReady');
  // Cancelling a pending attempt removes its frame and its late answer.
  const late = site.pending();
  replies.local.push(late.reply);
  elements.connect.click();
  await site.settle();
  elements.connect.click();
  late.resolve(site.answer('local'));
  await site.settle();
  assert.equal(elements.gateway.src, undefined);
  assert.match(elements.status.textContent, /בוטל/);
});

test('Cloud site connects by itself along every path that needs no prompt and remembers refusals for a day', async () => {
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const hour = 3600000;
  // A tablet: the local name does not exist there, so its permission stays 'prompt'. The remote
  // path that connected before is used without a click, and the welcome is never shown.
  const tablet = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'remote' },
    queued: { remote: ['ok'] },
    permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' },
  });
  assert.deepEqual(tablet.probes(), ['remote']);
  assert.deepEqual(tablet.phases, ['connecting']);
  assert.equal(tablet.elements.gateway.src, remote + '/');
  assert.equal(tablet.elements['starting-text'].textContent, 'פותח את החיבור מרחוק…');
  tablet.ready('remote');
  assert.deepEqual(tablet.phases, ['connecting', 'connected']);
  // Without these permission names, a path that never connected and could not be reached is skipped.
  const remembered = await loadCloudSite({
    queued: { remote: ['ok'] },
    stored: {
      'homehub.paths': JSON.stringify({
        local: { result: 'network', at: Date.now() - hour },
        remote: { result: 'ok', at: Date.now() - hour, okAt: Date.now() - hour },
      }),
    },
  });
  assert.deepEqual(remembered.probes(), ['remote']);
  // The home computer is refused by its own remote gateway; for a day only the local path is tried.
  const home = { preferredOrder: ['remote', 'local'], queued: { remote: [403], local: ['ok'] } };
  const refused = at => ({
    'homehub.connectedOnce': 'local',
    'homehub.paths': JSON.stringify({ remote: { result: 'refused', at } }),
  });
  const today = await loadCloudSite({ ...home, stored: refused(Date.now() - hour) });
  assert.deepEqual(today.probes(), ['local']);
  assert.equal(today.elements.gateway.src, local + '/');
  const tomorrow = await loadCloudSite({ ...home, stored: refused(Date.now() - 25 * hour) });
  assert.deepEqual(tomorrow.probes(), ['remote', 'local']);
  assert.equal(tomorrow.elements.gateway.src, local + '/', 'a refusal does not wait for the grace period');
  assert.ok(tomorrow.memory().remote.at > Date.now() - hour, 'the refusal is remembered again');
  // A blocked path is still tried, so a failed connection explains it.
  const denied = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'local' },
    permissions: { 'loopback-network': 'denied', 'local-network': 'granted' },
  });
  assert.deepEqual(denied.probes(), ['local', 'remote']);
  assert.deepEqual(denied.phases, ['connecting', 'landing']);
  assert.match(denied.elements.status.textContent, /החיבור האוטומטי לא הצליח/);
  assert.match(denied.elements['diagnostic-list'].children[0].textContent, /חוסם גישה לרשת המקומית/);
  // Nothing left to try without a prompt: the welcome waits for a click.
  const prompts = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'local' },
    permissions: { 'loopback-network': 'prompt', 'local-network': 'prompt' },
  });
  assert.equal(prompts.calls.length, 0);
  assert.deepEqual(prompts.phases, ['landing']);
  const granted = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'remote' },
    permissions: { 'loopback-network': 'granted', 'local-network': 'granted' },
  });
  assert.deepEqual(granted.probes(), ['local', 'remote']);
  const unsupported = await loadCloudSite({ stored: { 'homehub.connectedOnce': 'local' } });
  assert.equal(
    unsupported.calls[0]?.url,
    local + '/homehub-probe',
    'a browser without these permissions never prompts',
  );
  // The opening screen can be cancelled; the welcome then waits for a click.
  const pending = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'local' },
    queued: {
      local: [
        options =>
          new Promise((_resolve, reject) =>
            options.signal.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            ),
          ),
      ],
    },
  });
  assert.equal(pending.phase(), 'connecting');
  pending.elements['starting-cancel'].click();
  await pending.settle();
  assert.equal(pending.phase(), 'landing');
  assert.match(pending.elements.status.textContent, /בוטל/);
  assert.equal(pending.elements.diagnostics.hidden, true);
});

test('Cloud site honors a fixed path, keeps choices for the visit without storage and offers the other path once', async () => {
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const fixed = await loadCloudSite({ stored: { 'homehub.via': 'remote' } });
  assert.equal(fixed.elements.direct.href, remote + '/');
  assert.equal(fixed.elements['via-remote'].getAttribute('aria-checked'), 'true');
  fixed.elements.connect.click();
  await fixed.settle();
  assert.deepEqual(fixed.probes(), ['remote']);
  // "Always" means no fallback; the failure screen offers the other path for this attempt only.
  assert.equal(fixed.elements['try-other'].hidden, false);
  assert.equal(fixed.elements['try-other'].textContent, 'ניסיון חד־פעמי דרך החיבור המקומי');
  fixed.replies.local.push(async () => fixed.answer('local'));
  fixed.elements['try-other'].click();
  await fixed.settle();
  assert.equal(fixed.elements.gateway.src, local + '/');
  assert.equal(fixed.storage.get('homehub.via'), 'remote');
  const visit = await loadCloudSite({ search: '?via=remote-first' });
  assert.equal(visit.elements['via-remote-first'].getAttribute('aria-checked'), 'true');
  visit.elements.connect.click();
  await visit.settle();
  assert.deepEqual(visit.probes(), ['remote', 'local']);
  assert.equal(visit.storage.get('homehub.via'), undefined, '?via applies to this visit only');
  visit.elements['via-local'].click();
  assert.equal(visit.storage.get('homehub.via'), 'local');
  assert.equal(visit.elements['via-local'].getAttribute('aria-checked'), 'true');
  assert.equal(visit.elements['path-note'].textContent, 'נשמר למכשיר זה');
  assert.equal(visit.elements['via-note'].hidden, true);
  // Blocked storage (private browsing): a choice lasts for this visit, and the menu says so.
  const unsaved = await loadCloudSite({ blocked: true });
  assert.deepEqual(unsaved.phases, ['landing']);
  assert.equal(unsaved.elements['via-note'].hidden, false);
  unsaved.elements['via-remote'].click();
  assert.equal(unsaved.elements['via-remote'].getAttribute('aria-checked'), 'true');
  assert.equal(unsaved.elements['path-note'].textContent, 'הבחירה תחול עד סגירת הדף');
  assert.equal(unsaved.elements.direct.href, remote + '/');
  unsaved.elements.connect.click();
  await unsaved.settle();
  assert.deepEqual(unsaved.probes(), ['remote']);
  // A phone or tablet is not offered this computer's local HomeHub.
  const phone = await loadCloudSite({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Tablet) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  });
  phone.elements.connect.click();
  await phone.settle();
  assert.equal(phone.elements.diagnostics.hidden, false);
  assert.equal(phone.elements['local-home'].hidden, true);
  const single = await loadCloudSite({ gateways: { local: 'https://lan.example.test:38739' } });
  for (const via of ['via-remote', 'via-remote-first', 'via-local-first'])
    assert.equal(single.elements[via].hidden, true);
  const foreign = await loadCloudSite({ origin: 'https://other.example.test' });
  assert.equal(foreign.elements.connect.disabled, true);
  assert.deepEqual(foreign.phases, ['landing']);
  foreign.elements.connect.click();
  assert.equal(foreign.calls.length, 0);
});

test('Cloud site opens the screen of the home computer only on a click in the connected page', async () => {
  const userAgent = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36';
  const ask = { type: 'homehub:remote-desktop', version: 1 };
  const gateways = {
    local: 'https://home-lan.example.test:38739',
    remote: 'https://home-remote.example.test:38739',
  };
  for (const path of ['remote', 'local']) {
    const site = await loadCloudSite({ userAgent, gateways, queued: { [path]: ['ok'] } });
    site.elements.connect.click();
    await site.settle();
    site.ready(path, ask);
    assert.equal(site.location.href, undefined, 'the page is not connected yet');
    site.ready(path);
    // The home page is loaded again on the way back from an application.
    site.ready(path);
    const { contentWindow } = site.elements.gateway;
    site.window.listeners.message({ origin: 'https://evil.example', source: contentWindow, data: ask });
    site.window.listeners.message({ origin: gateways[path], source: {}, data: ask });
    site.ready(path, { ...ask, version: 2 });
    site.userActivation.isActive = false;
    site.ready(path, ask);
    assert.equal(site.location.href, undefined);
    site.userActivation.isActive = true;
    site.ready(path, { ...ask, name: 'evil.example' });
    assert.equal(site.location.href, connectionLink('home-remote.example.test', 'android'));
    site.ready(path, { ...ask, user: 'home' });
    assert.equal(site.location.href, connectionLink('home-remote.example.test', 'android', 'home'));
    site.ready(path, { ...ask, user: 'a&full address=s:evil.example' });
    assert.equal(site.location.href, connectionLink('home-remote.example.test', 'android'));
    assert.equal(site.phase(), 'connected');
  }
  // Without a remote path the site does not know the home computer.
  const single = await loadCloudSite({ userAgent, gateways: { local: gateways.local }, queued: { local: ['ok'] } });
  single.elements.connect.click();
  await single.settle();
  single.ready('local');
  single.ready('local', ask);
  assert.equal(single.location.href, undefined);
});

test('Cloud site waits for a home that answered before and connects by itself once it does', async () => {
  const android = {
    stored: { 'homehub.connectedOnce': 'remote' },
    permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' },
    userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36',
  };
  // The tablet has just started: the page is open before Tailscale is connected.
  const tablet = await loadCloudSite(android);
  assert.deepEqual(tablet.phases, ['connecting', 'landing']);
  assert.match(tablet.elements.status.textContent, /הדף ממשיך לבדוק/);
  assert.equal(tablet.elements['tailscale-help'].hidden, false);
  assert.match(tablet.elements['open-tailscale'].href, /^intent:.*package=com\.tailscale\.ipn;/);
  await tablet.fire(5000);
  assert.deepEqual(tablet.probes(), ['remote', 'remote'], 'the local path would open a prompt');
  assert.equal(tablet.phase(), 'landing', 'a quiet check does not flicker');
  // Tailscale is opened over the page: nothing is asked while hidden, and at once on the way back.
  tablet.document.visibilityState = 'hidden';
  await tablet.fire(5000);
  assert.equal(tablet.calls.length, 2);
  tablet.document.visibilityState = 'visible';
  tablet.replies.remote.push(
    async () => tablet.answer('remote'),
    async () => tablet.answer('remote'),
  );
  tablet.document.listeners.visibilitychange();
  await tablet.settle();
  assert.equal(tablet.elements.gateway.src, 'https://remote.example.test:38739/');
  tablet.ready('remote');
  assert.equal(tablet.phase(), 'connected');
  const asked = tablet.calls.length;
  await tablet.fire(5000);
  tablet.document.listeners.visibilitychange();
  tablet.window.listeners.online();
  await tablet.settle();
  assert.equal(tablet.calls.length, asked, 'nothing keeps asking after the connection');
  // It asks more rarely after about two minutes, and never forgets to.
  const away = await loadCloudSite(android);
  for (let look = 0; look < 24; look++) await away.fire(5000);
  assert.equal(away.calls.length, 25);
  assert.deepEqual(away.delays(), [30000]);
  away.window.listeners.online();
  await away.settle();
  assert.equal(away.calls.length, 26);
  assert.deepEqual(away.delays(), [30000]);
  // A cancelled attempt, a refused device and a browser that never connected are left alone.
  const cancelled = await loadCloudSite(android);
  cancelled.replies.remote.push(cancelled.pending().reply);
  cancelled.elements.connect.click();
  await cancelled.settle();
  cancelled.elements.connect.click();
  await cancelled.settle();
  assert.deepEqual(cancelled.delays(), []);
  const refused = await loadCloudSite({ ...android, queued: { remote: [403] } });
  assert.deepEqual(refused.delays(), []);
  assert.equal(refused.elements['tailscale-help'].hidden, true);
  const first = await loadCloudSite({ ...android, stored: {} });
  first.elements.connect.click();
  await first.settle();
  assert.deepEqual(first.delays(), []);
  // A question that nobody waits for any more is withdrawn: by a click, and when the page is left.
  const left = await loadCloudSite(android);
  const withdrawn = [];
  const ask = async start => {
    const question = left.pending();
    left.replies.remote.push(question.reply);
    await start();
    withdrawn.push(left.calls.at(-1).options.signal);
    assert.equal(withdrawn.at(-1).aborted, false);
  };
  await ask(() => left.fire(5000));
  left.window.listeners.pagehide({ persisted: true });
  await left.settle();
  assert.equal(withdrawn[0].aborted, true);
  assert.deepEqual(left.delays(), [], 'a page that was left asks nothing');
  await ask(async () => {
    left.window.listeners.pageshow({ persisted: true });
    left.document.listeners.visibilitychange();
    await left.settle();
  });
  assert.equal(left.calls.length, 3, 'a page that is shown again asks once');
  left.replies.remote.push(left.pending().reply);
  left.elements.connect.click();
  await left.settle();
  assert.equal(withdrawn[1].aborted, true);
  assert.deepEqual(left.probes().slice(3).sort(), ['local', 'remote'], 'a click asks along both paths');
  assert.deepEqual(left.delays(), [6000], 'only the attempt of the click is under way');
  // A permission answer that arrives after the page stopped waiting starts no question.
  const slow = await loadCloudSite(android);
  slow.permissionGate = Promise.withResolvers();
  await slow.fire(5000);
  slow.window.listeners.pagehide({ persisted: true });
  slow.permissionGate.resolve();
  await slow.settle();
  assert.equal(slow.calls.length, 1);
  // Other systems have no such application to open, and still wait.
  const computer = await loadCloudSite({ ...android, userAgent: undefined });
  assert.equal(computer.elements['tailscale-help'].hidden, true);
  assert.deepEqual(computer.delays(), [5000]);
});

test('Cloud dist rejects unrelated files and concurrent builders without deleting previous output', async t => {
  const folder = await testWorkspace(t, 'cloud-dist');
  const config = join(folder, 'config.json');
  await fs.writeFile(
    config,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://home-lan.example.test:38739' }),
  );
  const output = await buildCloudWeb(config, folder);
  assert.equal(output, join(folder, 'dist'));
  const original = await fs.readFile(join(output, 'site-config.js'), 'utf8');
  await fs.writeFile(join(output, 'private.txt'), 'do not delete');
  await assert.rejects(buildCloudWeb(config, folder), /unrelated files/);
  assert.equal(await fs.readFile(join(output, 'private.txt'), 'utf8'), 'do not delete');
  assert.equal(await fs.readFile(join(output, 'site-config.js'), 'utf8'), original);
  await fs.unlink(join(output, 'private.txt'));
  // A build of an earlier version had fewer files.
  await fs.unlink(join(output, 'heebo-latin.woff2'));
  await buildCloudWeb(config, folder);
  assert.ok((await fs.readdir(output)).includes('heebo-latin.woff2'));
  // Without the two files that only a build writes, the folder may belong to another tool.
  await fs.unlink(join(output, '_headers'));
  await assert.rejects(buildCloudWeb(config, folder), /unrelated files/);
  await fs.writeFile(join(output, '_headers'), '');
  await buildCloudWeb(config, folder, async () => {
    await assert.rejects(buildCloudWeb(config, folder), { code: 'EEXIST' });
  });
  assert.deepEqual((await fs.readdir(folder)).sort(), ['config.json', 'dist']);
});

test('Cloud deployment validates account project and production domain, uploads only isolated public assets and fails closed', async t => {
  const { deployCloudWeb, deploySettings, productionBranch, snapshotPublicFiles, wranglerArgs } =
    await import('../scripts/deploy-cloud-web.mts');
  const { publicFiles } = await import('../scripts/build-cloud-web.mts');
  const folder = await testWorkspace(t, 'cloud-deploy');
  const configPath = join(folder, 'cloud.json'),
    deployConfigPath = join(folder, 'deploy.json');
  const cloudOrigin = 'https://home.example.test',
    gatewayOrigin = 'https://home-lan.example.test:38739';
  const settings = { accountId: 'a'.repeat(32), projectName: 'homehub-test' };
  // Regression: both credential parsing and deploy validation used to reject
  // an opaque Bearer token with dots or more than 512 characters.
  const token = 'synthetic.' + 'x'.repeat(600) + '.signature';
  await fs.writeFile(configPath, JSON.stringify({ cloudOrigin, gatewayOrigin }));
  await fs.writeFile(deployConfigPath, JSON.stringify(settings));
  await fs.writeFile(join(folder, 'private.txt'), token);
  const good = {
    name: settings.projectName,
    source: null,
    domains: ['homehub-test.pages.dev', 'home.example.test'],
    production_branch: 'main',
  };
  let project = good,
    calls = 0,
    runFails = false,
    captured;
  const request = async (url, options) => {
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/pages/projects/${settings.projectName}`,
    );
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return { ok: true, json: async () => ({ success: true, result: project }) };
  };
  const run = async (args, cwd, env) => {
    calls++;
    captured = cwd;
    assert.deepEqual(args, wranglerArgs(settings.projectName, 'main'));
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, settings.accountId);
    assert.equal(env.CLOUDFLARE_API_TOKEN, token);
    assert.deepEqual(await fs.readdir(cwd), ['site']);
    const assets = (await fs.readdir(join(cwd, 'site'))).sort();
    assert.deepEqual(assets, [...publicFiles].sort());
    for (const name of assets) {
      const data = await fs.readFile(join(cwd, 'site', name));
      assert.deepEqual(data, await fs.readFile(join(folder, 'dist', name)));
      assert.equal(data.includes(token), false);
    }
    if (runFails) throw new Error('simulated upload failure');
  };
  const options = { configPath, deployConfigPath, workspace: folder, token, request, run };
  assert.equal(await deployCloudWeb(options), cloudOrigin);
  assert.equal(calls, 1);
  await assert.rejects(fs.stat(captured), { code: 'ENOENT' });
  for (const invalid of [
    { ...good, domains: ['other.example.test'] },
    { ...good, source: { type: 'github' } },
    { ...good, name: 'wrong' },
    { ...good, production_branch: '--wrong' },
  ]) {
    project = invalid;
    await assert.rejects(deployCloudWeb(options), /Direct Upload/);
  }
  assert.equal(calls, 1);
  project = good;
  await assert.rejects(deployCloudWeb({ ...options, request: async () => ({ ok: false, status: 403 }) }), /403/);
  assert.throws(() => deploySettings({ ...settings, projectName: 'x & whoami' }));
  assert.equal(productionBranch(good, settings, cloudOrigin), 'main');
  runFails = true;
  await assert.rejects(deployCloudWeb(options), /simulated upload failure/);
  assert.equal(calls, 2);
  await assert.rejects(fs.stat(captured), { code: 'ENOENT' });
  assert.equal((await fs.readdir(join(folder, 'dist'))).length, publicFiles.length);
  await fs.writeFile(join(folder, 'dist', 'secret.json'), token);
  await assert.rejects(snapshotPublicFiles(join(folder, 'dist'), join(folder, 'unsafe')), /Unexpected content/);
  assert.equal(await fs.readFile(join(folder, 'private.txt'), 'utf8'), token);
});

test('Cloud LAN configuration validates address subnet and certificate before writing the local listener', async t => {
  const { configureCloudLan } = await import('../scripts/configure-cloud-lan.mts');
  const folder = await testWorkspace(t, 'cloud-lan-config');
  const configPath = join(folder, 'cloud.json');
  const cloudOrigin = 'https://home.example.test',
    gatewayOrigin = 'https://home-lan.example.test:38739';
  await fs.writeFile(configPath, JSON.stringify({ cloudOrigin, gateways: { local: gatewayOrigin } }));
  const options = {
    configPath,
    directory: folder,
    address: '192.168.1.20',
    subnet: '192.168.1.0/24',
    interfaces: { test: [{ address: '192.168.1.20', internal: false }] },
  };
  await assert.rejects(configureCloudLan(options));
  await testCertificate(folder, 'DNS:home-lan.example.test');
  await assert.rejects(configureCloudLan({ ...options, subnet: '192.168.2.0/24' }), /permitted subnet/);
  await assert.rejects(configureCloudLan({ ...options, address: '192.168.1.21' }), /not assigned/);
  assert.deepEqual(
    (await fs.readdir(folder)).filter(name => name.startsWith('gateways')),
    [],
  );
  const result = await configureCloudLan(options);
  assert.equal(result.origin, gatewayOrigin);
  assert.equal(result.path, join(folder, 'gateways.json'));
  assert.equal(result.backup, undefined);
  const local = {
    enabled: true,
    address: options.address,
    hostname: 'home-lan.example.test',
    port: 38739,
    subnets: [options.subnet],
    cloudOrigin,
  };
  assert.deepEqual(JSON.parse(await fs.readFile(result.path, 'utf8')), { format: 2, listeners: { local } });
  assert.equal((await configureCloudLan(options)).backup, undefined);
  const before = await fs.readFile(result.path, 'utf8');
  const changed = await configureCloudLan({ ...options, subnet: '192.168.1.0/25' });
  assert.equal(await fs.readFile(changed.backup, 'utf8'), before);
  assert.deepEqual(JSON.parse(await fs.readFile(result.path, 'utf8')).listeners.local.subnets, ['192.168.1.0/25']);
});

test('Explicit this-PC gateway is bound only to loopback and requires the configured cloud origin', () => {
  const config = {
    enabled: true,
    scope: 'this-pc',
    address: '127.0.0.1',
    hostname: 'lan.example.test',
    port: 38739,
    subnets: ['127.0.0.1/32'],
    cloudOrigin: 'https://home.example.test',
  };
  const settings = gatewaySettings(config);
  assert.equal(settings.accepts('127.0.0.1'), true);
  for (const peer of ['127.0.0.2', '192.168.1.20', '::1', undefined]) assert.equal(settings.accepts(peer), false);
  for (const change of [
    { scope: undefined },
    { scope: 'unknown' },
    { address: '192.168.1.20' },
    { subnets: ['127.0.0.0/8'] },
    { subnets: ['127.0.0.1/32', '192.168.1.0/24'] },
    { cloudOrigin: undefined },
  ])
    assert.throws(() => gatewaySettings({ ...config, ...change }));
});

test('Same-PC configuration validates TLS and does not depend on network adapters', async t => {
  const { configureCloudLan } = await import('../scripts/configure-cloud-lan.mts');
  const folder = await testWorkspace(t, 'cloud-this-pc');
  const configPath = join(folder, 'cloud.json');
  await fs.writeFile(
    configPath,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://lan.example.test:38739' }),
  );
  const options = { configPath, directory: folder, thisPC: true, interfaces: {} };
  await assert.rejects(configureCloudLan(options));
  await testCertificate(folder, 'DNS:lan.example.test');
  await configureCloudLan(options);
  const config = JSON.parse(await fs.readFile(join(folder, 'gateways.json'), 'utf8')).listeners.local;
  assert.equal(config.scope, 'this-pc');
  assert.equal(config.address, '127.0.0.1');
  assert.deepEqual(config.subnets, ['127.0.0.1/32']);
  assert.equal(gatewaySettings(config).accepts('192.168.1.20'), false);
});

test('Wrangler OAuth and API token are accepted without exposing credential output; account discovery is unambiguous', async () => {
  const { authToken, discoverProject, productionBranch, deploySettings } =
    await import('../scripts/deploy-cloud-web.mts');
  const token = 'cfoat_' + 'x'.repeat(40),
    cloud = 'https://home.example.test';
  const good = { name: 'home', source: null, domains: ['home.example.test'], production_branch: 'main' };
  for (const type of ['oauth', 'api_token']) {
    for (const credential of [token, 'synthetic.' + 'x'.repeat(600) + '.signature', 'opaque~+/==', 'a']) {
      assert.equal(authToken(JSON.stringify({ type, token: credential })), credential);
    }
  }
  for (const malformed of [
    'not json',
    JSON.stringify({ type: 'api_key', key: token }),
    JSON.stringify({ type: token, token }),
    JSON.stringify({ type: 'oauth', token: 'too short' }),
    JSON.stringify({ type: 'oauth', token: token + '\n' }),
    JSON.stringify({ type: 'oauth', token: token + '\r\nInjected: yes' }),
    JSON.stringify({ type: 'oauth', token: '' }),
    JSON.stringify({ type: 'oauth', token: null }),
  ]) {
    assert.throws(
      () => authToken(malformed),
      error => !error.message.includes(token),
    );
  }
  assert.throws(() => authToken(JSON.stringify({ type: 'api_key', key: token })), /Global API Key/);
  assert.throws(() => authToken(JSON.stringify({ type: 'oauth', token: '' })), /missing or malformed Bearer/);
  assert.throws(() => authToken('not json'), /non-JSON/);
  assert.throws(() => authToken(JSON.stringify({ type: 'unknown', token })), /unsupported authentication type/);
  const accounts = [{ id: 'a'.repeat(32) }, { id: 'b'.repeat(32) }];
  let duplicate = false,
    missing = false;
  const request = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    if (url.includes('/accounts?'))
      return { ok: true, json: async () => ({ success: true, result: accounts, result_info: { total_pages: 1 } }) };
    if (missing || (!duplicate && url.includes(accounts[0].id))) return { ok: false, status: 404 };
    return { ok: true, json: async () => ({ success: true, result: good }) };
  };
  const settings = deploySettings({ projectName: 'home' });
  const found = await discoverProject(settings, cloud, token, request);
  assert.equal(found.settings.accountId, accounts[1].id);
  assert.equal(productionBranch(found.project, found.settings, cloud), 'main');
  duplicate = true;
  await assert.rejects(discoverProject(settings, cloud, token, request), /exactly one/);
  missing = true;
  await assert.rejects(discoverProject(settings, cloud, token, request), /exactly one/);
  await assert.rejects(
    discoverProject(settings, cloud, token, async () => ({ ok: false, status: 403 })),
    /403/,
  );
});

test('Cloud build keeps apps in a sandboxed frame and delegates only the configured gateway', async t => {
  const folder = await testWorkspace(t, 'cloud-navigation');
  const config = join(folder, 'cloud.json');
  await fs.writeFile(
    config,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://lan.example.test:38739' }),
  );
  const output = await buildCloudWeb(config, folder);
  const html = await fs.readFile(join(output, 'index.html'), 'utf8');
  const sandbox = /sandbox="([^"]+)"/.exec(html)[1].split(' ');
  // A link of an application opens an ordinary tab, but nothing in the frame may move the site itself.
  assert.deepEqual(sandbox, [
    'allow-scripts',
    'allow-same-origin',
    'allow-forms',
    'allow-downloads',
    'allow-popups',
    'allow-popups-to-escape-sandbox',
  ]);
  assert.doesNotMatch(html, /allowfullscreen/);
  assert.match(html, /id="connection-header"/);
  const css = await fs.readFile(join(output, 'site.css'), 'utf8');
  assert.match(html, /id="homehub-shell"/);
  assert.match(html, /id="homehub-content"/);
  assert.match(css, /#homehub-content > #gateway\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*height:\s*100dvh/);
  assert.doesNotMatch(css, /(?:^|[},])\s*iframe\s*\{/m);
  assert.doesNotMatch(css, /(?:^|[},])\s*\[hidden\]\s*\{/m);
  const headers = await fs.readFile(join(output, '_headers'), 'utf8');
  assert.match(headers, /default-src 'self';/);
  assert.match(headers, /worker-src 'none'/);
  assert.match(html, /<template id="gateway-template">\s*<iframe/);
  assert.match(headers, /microphone=\(self "https:\/\/lan\.example\.test:38739"\)/);
  assert.match(headers, /loopback-network=\(self "https:\/\/lan\.example\.test:38739"\)/);
});

test('Default cloud site configuration is present in source and matches the deployed domain', async () => {
  const { readCloudConfig } = await import('../scripts/build-cloud-web.mts');
  const config = await readCloudConfig(new URL('../config/cloud-web.example.json', import.meta.url));
  assert.deepEqual(config, {
    cloudOrigin: 'https://home.bargig-furniture.com',
    gateways: {
      local: 'https://home-lan.bargig-furniture.com:38739',
      remote: 'https://home-remote.bargig-furniture.com:38739',
    },
    preferredOrder: ['remote', 'local'],
    localHome: 'http://127.0.0.1:38732/',
  });
  // The installation and the gateway page name the same computer as the site.
  assert.equal(homeSettings.site, config.cloudOrigin);
  assert.equal(homeSettings.homeComputer, new URL(config.gateways.remote).hostname);
});

test('Cloud build validates the preferred path order and the local Hub address and publishes them to the site', async t => {
  const { readCloudConfig } = await import('../scripts/build-cloud-web.mts');
  const folder = await testWorkspace(t, 'cloud-order');
  const config = join(folder, 'config.json');
  const gateways = { local: 'https://home-lan.example.test:38739', remote: 'https://home-remote.example.test:38739' };
  const read = async value => {
    await fs.writeFile(config, JSON.stringify(value));
    return readCloudConfig(config);
  };
  const base = { cloudOrigin: 'https://home.example.test', gateways };
  // Without the field the earlier order stays: local first.
  assert.deepEqual((await read(base)).preferredOrder, ['local', 'remote']);
  assert.deepEqual((await read({ ...base, preferredOrder: ['remote', 'local'] })).preferredOrder, ['remote', 'local']);
  assert.deepEqual(
    (await read({ ...base, preferredOrder: ['remote'] })).preferredOrder,
    ['remote', 'local'],
    'an unlisted path comes last',
  );
  assert.deepEqual(
    await read({ cloudOrigin: base.cloudOrigin, gatewayOrigin: gateways.local, localHome: 'http://localhost:39732/' }),
    {
      cloudOrigin: base.cloudOrigin,
      gateways: { local: gateways.local },
      preferredOrder: ['local'],
      localHome: 'http://localhost:39732/',
    },
  );
  for (const preferredOrder of [[], ['remote', 'remote'], ['local', 'tailnet'], 'remote', [1], null]) {
    await assert.rejects(read({ ...base, preferredOrder }), /preferredOrder/);
  }
  await assert.rejects(
    read({ cloudOrigin: base.cloudOrigin, gateways: { local: gateways.local }, preferredOrder: ['remote', 'local'] }),
    /preferredOrder/,
  );
  for (const localHome of [
    'https://127.0.0.1:38732/',
    'http://192.168.1.20:38732/',
    'http://127.0.0.1/',
    'http://127.0.0.1:38732/home',
    'http://127.0.0.1:38732',
    'http://user@127.0.0.1:38732/',
    'http://127.0.0.1:38732/?x=1',
    38732,
  ]) {
    await assert.rejects(read({ ...base, localHome }), /localHome/);
  }
  await assert.rejects(read({ ...base, extra: true }), /Invalid cloud web configuration/);
  await assert.rejects(read({ ...base, gatewayOrigin: gateways.local }), /Invalid cloud web configuration/);
  await fs.writeFile(config, JSON.stringify({ ...base, preferredOrder: ['remote', 'local'] }));
  const output = await buildCloudWeb(config, folder);
  const published = await fs.readFile(join(output, 'site-config.js'), 'utf8');
  assert.match(published, /export const preferredOrder = Object\.freeze\(\["remote","local"\]\);/);
  assert.match(published, /export const localHome = "http:\/\/127\.0\.0\.1:38732\/";/);
  // The local Hub is reached by a plain link: it is neither probed nor framed by the site.
  const headers = await fs.readFile(join(output, '_headers'), 'utf8');
  assert.doesNotMatch(headers, /127\.0\.0\.1|localhost/);
});

async function issueTestCertificateChain(dir, host) {
  const run = promisify(execFile);
  const { stdout } = await run('git', ['--exec-path']);
  const bundled = resolve(stdout.trim(), '../../../usr/bin/openssl.exe');
  const openssl =
    process.env.HOMEHUB_OPENSSL ||
    (await fs.access(bundled).then(
      () => bundled,
      () => 'openssl',
    ));
  await fs.mkdir(dir, { recursive: true });
  const command = args => run(openssl, args, { cwd: dir, windowsHide: true });
  await command([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '3',
    '-subj',
    '/CN=Test Root',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout',
    'root.key',
    '-out',
    'root.pem',
  ]);
  await command([
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=Test Intermediate',
    '-keyout',
    'intermediate.key',
    '-out',
    'intermediate.csr',
  ]);
  await fs.writeFile(
    join(dir, 'intermediate.ext'),
    'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n',
  );
  await command([
    'x509',
    '-req',
    '-in',
    'intermediate.csr',
    '-CA',
    'root.pem',
    '-CAkey',
    'root.key',
    '-CAcreateserial',
    '-days',
    '2',
    '-extfile',
    'intermediate.ext',
    '-out',
    'intermediate.pem',
  ]);
  await command([
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=' + host,
    '-keyout',
    host + '-key.pem',
    '-out',
    'leaf.csr',
  ]);
  await fs.writeFile(
    join(dir, 'leaf.ext'),
    'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:' + host + '\nextendedKeyUsage=serverAuth\n',
  );
  await command([
    'x509',
    '-req',
    '-in',
    'leaf.csr',
    '-CA',
    'intermediate.pem',
    '-CAkey',
    'intermediate.key',
    '-CAcreateserial',
    '-days',
    '3',
    '-extfile',
    'leaf.ext',
    '-out',
    'leaf.pem',
  ]);
  const [leaf, intermediate, root] = await Promise.all(
    ['leaf.pem', 'intermediate.pem', 'root.pem'].map(name => fs.readFile(join(dir, name))),
  );
  const chain = Buffer.concat([leaf, intermediate]);
  const certificatePath = join(dir, host + '-chain.pem');
  await fs.writeFile(certificatePath, chain);
  return { certificatePath, keyPath: join(dir, host + '-key.pem'), chain, leaf, intermediate, root };
}

test(
  'Managed ACME TLS validates the complete chain and never falls back to local PEMs',
  { timeout: 30000 },
  async t => {
    const folder = await testWorkspace(t, 'acme-chain');
    const host = 'home-lan.example.test';
    const dir = acmePemDirectory(host, folder);
    assert.equal(dir, join(folder, 'HomeHub-ACME', 'certificates', host));
    for (const unsafe of ['../secret', '127.0.0.1', 'a/b.example.test', 'x..example.test'])
      assert.throws(() => acmePemDirectory(unsafe, folder));
    const { chain, leaf, intermediate, root } = await issueTestCertificateChain(dir, host);
    const anchors = [new X509Certificate(root)];
    assert.equal(validateAcmeChain(chain, anchors), +new X509Certificate(intermediate).validToDate);
    assert.throws(() => validateAcmeChain(leaf, anchors), /Incomplete/);
    assert.throws(
      () => validateAcmeChain(Buffer.concat([leaf, root]), anchors),
      /Invalid managed ACME certificate chain/,
    );
    assert.throws(() => validateAcmeChain(Buffer.concat([chain, Buffer.from('partial')]), anchors), /Incomplete/);
    assert.throws(() => validateAcmeChain(chain, []), /public root/);
    assert.throws(() => validateAcmeChain(chain, anchors, Date.now() + 4 * 86400000), /validity/);
    const previous = process.env.ProgramW6432;
    process.env.ProgramW6432 = folder;
    try {
      await testCertificate(folder, 'DNS:' + host);
      assert.ok((await gatewayTls(folder, host)).expiresAt);
      await assert.rejects(gatewayTls(folder, host, 'acme'), /public root/);
      const configPath = join(folder, 'cloud.json');
      await fs.writeFile(
        configPath,
        JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://' + host + ':38739' }),
      );
      const { configureCloudLan } = await import('../scripts/configure-cloud-lan.mts');
      await assert.rejects(
        configureCloudLan({ configPath, directory: folder, thisPC: true, acme: true }),
        /public root/,
      );
      assert.equal((await fs.readdir(folder)).includes('gateways.json'), false);
      const value = {
        enabled: true,
        scope: 'this-pc',
        address: '127.0.0.1',
        hostname: host,
        port: 38739,
        subnets: ['127.0.0.1/32'],
        cloudOrigin: 'https://home.example.test',
        tlsSource: 'acme',
      };
      assert.equal(gatewaySettings(value).tlsSource, 'acme');
      assert.throws(() => gatewaySettings({ ...value, tlsSource: 'arbitrary' }));
    } finally {
      if (previous === undefined) delete process.env.ProgramW6432;
      else process.env.ProgramW6432 = previous;
    }
  },
);

test('Remembered login survives gateway process recreation without storing bearer or access key; logout and rotation revoke it durably', async t => {
  const dir = await testWorkspace(t, 'remembered');
  assert.equal(sessionAge(true), 365 * 86400);
  assert.equal(sessionAge(false), 8 * 3600);
  const binding = 'gateway-test-config',
    peer = '127.0.0.1';
  const req = token => ({ headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: peer } });
  let access = await gatewayAccess(dir);
  const account = await access.update('set', 'household', 'control', 'camera,dreame');
  const token = await access.login(account.name, account.accessKey, peer, binding, true);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const temporary = await access.login(account.name, account.accessKey, peer, binding, false);
  const saved = await fs.readFile(join(dir, 'lan-accounts.json'), 'utf8');
  assert.ok(!saved.includes(token) && !saved.includes(temporary) && !saved.includes(account.accessKey));
  assert.equal(JSON.parse(saved).sessions.length, 1);
  assert.ok(JSON.parse(saved).sessions[0].expires - Date.now() > 364 * 86400000);
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(token), binding).account.name, 'household');
  assert.equal(access.current(req(temporary), binding), null);
  assert.equal(access.current(req(token), 'other-config'), null);
  assert.equal(access.current({ ...req(token), socket: { remoteAddress: '127.0.0.2' } }, binding), null);
  assert.equal(
    access.current(
      { ...req(token), headers: { cookie: '__Host-homehub-lan=' + token + '; __Host-homehub-lan=' + token } },
      binding,
    ),
    null,
  );
  const granted = await access.update('grant', 'household', 'aircare');
  assert.deepEqual(granted.apps, ['camera', 'dreame', 'aircare']);
  assert.equal(granted.accessKey, undefined);
  assert.ok(access.current(req(token), binding).account.apps.includes('aircare'));
  assert.ok(await access.login(account.name, account.accessKey, peer, binding, false));
  await access.end(access.current(req(token), binding).id);
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(token), binding), null);
  const old = await access.login(account.name, account.accessKey, peer, binding, true);
  const rotated = await access.update('set', 'household', 'view', 'aircare');
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(old), binding), null);
  assert.equal(await access.login(account.name, account.accessKey, peer, binding, true), null);
  const fresh = await access.login(rotated.name, rotated.accessKey, peer, binding, true);
  await access.update('revoke', 'household');
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(fresh), binding), null);
  access.shutdown();
});

test('Long expiry re-arms the timer and revokes active streams only at the deadline', async t => {
  const dir = await testWorkspace(t, 'long-expiry');
  const access = await gatewayAccess(dir);
  const account = await access.update('set', 'household', 'control', 'camera');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-01T00:00:00Z') });
  try {
    const token = await access.login(account.name, account.accessKey, '127.0.0.1', 'binding', true);
    const req = { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: '127.0.0.1' } };
    const session = access.current(req, 'binding');
    assert.ok(session);
    let closed = 0;
    assert.equal(
      access.track(session, { once() {} }, () => closed++),
      true,
    );
    t.mock.timers.tick(0x7fffffff);
    assert.ok(access.current(req, 'binding'));
    assert.equal(closed, 0);
    t.mock.timers.tick(365 * 86400000 - 0x7fffffff - 1);
    assert.ok(access.current(req, 'binding'));
    t.mock.timers.tick(1);
    assert.equal(access.current(req, 'binding'), null);
    assert.equal(closed, 1);
  } finally {
    access.shutdown();
    t.mock.timers.reset();
  }
});

test('A remembered device that is used never has to sign in again, and an unused one does after a year', async t => {
  const dir = await testWorkspace(t, 'lasting-login');
  const day = 86400000;
  const userAgent = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36';
  const file = join(dir, 'lan-accounts.json');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-01T00:00:00Z') });
  let access = await gatewayAccess(dir);
  try {
    const account = await access.update('set', 'household', 'control', 'camera');
    const login = remember =>
      access.login(account.name, account.accessKey, '100.80.1.21', 'remote', remember, undefined, userAgent);
    const request = token => ({
      headers: { cookie: '__Host-homehub-lan=' + token, 'user-agent': userAgent },
      socket: { remoteAddress: '100.80.1.21' },
    });
    const visit = token => {
      const session = access.current(request(token), 'remote');
      return session && { renewed: access.renew(request(token), session.id) };
    };
    // A session of the previous version: thirty days from its login, and nothing about the device.
    const token = await login(true);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    const { id, name, peer, binding } = stored.sessions[0];
    stored.sessions = [{ id, name, peer, binding, expires: Date.now() + 13 * day, remember: true }];
    access.shutdown();
    await fs.writeFile(file, JSON.stringify(stored));
    access = await gatewayAccess(dir);
    assert.deepEqual(
      access.devices([]).map(({ device, signedInAt, lastUsedAt }) => [device, signedInAt, lastUsedAt]),
      [[null, null, null]],
    );
    const cookie = visit(token).renewed;
    assert.equal(cookie, sessionCookie(token, 365 * 86400), 'the same token, for a full year again');
    assert.equal(visit(token).renewed, null, 'once a day at most');
    // Two years of use every other week, with a restart of the service each time.
    for (let elapsed = 0; elapsed < 730; elapsed += 14) {
      t.mock.timers.tick(14 * day);
      assert.ok(visit(token).renewed, 'day ' + elapsed);
      // Requests queue behind the renewal's write.
      await access.end(undefined);
      access.shutdown();
      access = await gatewayAccess(dir);
    }
    const [known] = access.devices([{ binding: 'remote', path: 'remote' }]);
    assert.deepEqual(
      [known.device, known.path, known.address, known.remembered, known.lastUsedAt],
      ['Chrome · Android', 'remote', '100.80.1.21', true, new Date().toISOString()],
    );
    const temporary = await login(false);
    t.mock.timers.tick(7 * 3600000);
    assert.equal(visit(temporary).renewed, null, 'a temporary login keeps its fixed end');
    t.mock.timers.tick(3600000);
    assert.equal(visit(temporary), null);
    t.mock.timers.tick(365 * day);
    assert.equal(visit(token), null, 'unused for a year');
  } finally {
    access.shutdown();
    t.mock.timers.reset();
  }
});

test('An application page renews the login together with its own cookie, once', async t => {
  let gateway, access, upstream;
  const dir = await testWorkspace(t, 'renewed-cookie', () => {
    access?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    upstream?.closeAllConnections();
    upstream?.close();
  });
  const ca = await testCertificate(dir);
  access = await gatewayAccess(dir);
  const account = await access.update('set', 'household', 'view', 'climate');
  upstream = createServer((_, res) =>
    res
      .writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'tadiran_climate_session=' + 'a'.repeat(43) + '; Path=/; HttpOnly',
      })
      .end('<head></head>'),
  );
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port;
  const settings = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port: 0,
    origin: '',
    homeOrigin: local,
    accepts: peer => peer === '127.0.0.1',
  };
  gateway = await listenGateway(settings, dir, access, { target: () => local, status: () => [] });
  settings.origin = 'https://localhost:' + gateway.address().port;
  const token = await access.login(account.name, account.accessKey, '127.0.0.1', gatewayBinding(settings), true);
  const file = join(dir, 'lan-accounts.json');
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  stored.sessions[0].expires = Date.now() + 86400000;
  access.shutdown();
  await fs.writeFile(file, JSON.stringify(stored));
  const reloaded = await gatewayAccess(dir);
  Object.assign(access, reloaded);
  const cookies = path =>
    new Promise((resolve, reject) => {
      const headers = { Cookie: '__Host-homehub-lan=' + token };
      const req = request(settings.origin + path, { ca, family: 4, agent: false, headers }, res => {
        res.resume();
        res.on('end', () => resolve({ code: res.statusCode, cookies: res.headers['set-cookie'] ?? [] }));
      });
      req.on('error', reject);
      req.end();
    });
  const page = await cookies('/apps/climate/');
  assert.equal(page.code, 200);
  assert.equal(page.cookies[0], sessionCookie(token, 365 * 86400));
  assert.match(page.cookies[1], /^__Secure-hh-tadiran_climate_session=a{43}; Path=\/apps\/climate\/;/);
  assert.equal(page.cookies.length, 2);
  assert.deepEqual((await cookies('/api/v1/status')).cookies, [], 'renewed already');
  await access.end(undefined);
  assert.ok(JSON.parse(await fs.readFile(file, 'utf8')).sessions[0].expires > Date.now() + 364 * 86400000);
  // The list and the removal belong to an account that controls everything.
  assert.equal((await cookies('/api/v1/system/devices')).code, 403);
});

test('The management page passes the gateway only for an account that controls every application', async t => {
  let gateway, access, hub;
  const dir = await testWorkspace(t, 'gateway-management', () => {
    access?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    hub?.closeAllConnections();
    hub?.close();
  });
  const ca = await testCertificate(dir);
  access = await gatewayAccess(dir);
  const seen = [];
  hub = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.url === '/manage/')
      return res
        .writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" })
        .end('<html><head></head></html>');
    res
      .writeHead(req.method === 'POST' ? 202 : 200, {
        'Content-Type': 'application/json',
        Location: '/api/v1/system/operations/' + 'b'.repeat(32),
      })
      .end('{}');
  });
  hub.listen(0, '127.0.0.1');
  await once(hub, 'listening');
  const local = 'http://127.0.0.1:' + hub.address().port;
  const settings = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port: 0,
    origin: '',
    homeOrigin: local,
    cloudOrigin: 'https://home.example.test',
    accepts: peer => peer === '127.0.0.1',
  };
  let homeComputer = false;
  gateway = await listenGateway(settings, dir, access, {
    target: id => (id === 'hub' ? local : null),
    status: () => [],
    homeComputer: () => homeComputer,
    windowsUser: 'home',
  });
  settings.origin = 'https://localhost:' + gateway.address().port;
  const send = (path, token, method = 'GET', headers = {}) =>
    new Promise((resolve, reject) => {
      const cookie = token && { Cookie: '__Host-homehub-lan=' + token };
      const options = { ca, family: 4, agent: false, method, headers: { ...cookie, ...headers } };
      const req = request(settings.origin + path, options, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
        );
      });
      req.on('error', reject);
      req.end();
    });
  const sign = async (name, role, apps) => {
    const { accessKey } = await access.update('set', name, role, apps);
    return access.login(name, accessKey, '127.0.0.1', gatewayBinding(settings), true);
  };
  const owner = await sign('household', 'control', 'all');
  const restart = '/api/v1/system/apps/camera/restart';
  const operator = { Origin: settings.origin, 'X-HomeHub-Client': 'management', Prefer: 'respond-async' };
  for (const [name, role, apps] of [
    ['viewer', 'view', 'all'],
    ['partial', 'control', 'camera,climate'],
  ]) {
    const token = await sign(name, role, apps);
    const status = JSON.parse((await send('/api/v1/status', token)).body);
    assert.deepEqual([status.manage, status.remoteDesktop, status.remoteUser], [false, false, undefined], name);
    for (const path of ['/manage/', '/assets/manage.js', '/api/v1/system/status', '/api/v1/system/devices'])
      assert.equal((await send(path, token)).status, 403, name + ' ' + path);
    assert.equal((await send(restart, token, 'POST', operator)).status, 403, name);
  }
  // Without a login the page leads to the login, and nothing else says anything.
  const guest = await send('/manage/');
  assert.deepEqual([guest.status, guest.headers.location], [302, '/']);
  assert.equal((await send('/api/v1/system/status')).status, 401);
  assert.equal((await send(restart, undefined, 'POST', operator)).status, 401);
  assert.equal(seen.length, 0, 'the Hub was not asked');

  const offered = async (token = owner) => {
    const status = JSON.parse((await send('/api/v1/status', token)).body);
    assert.equal(status.manage, true);
    // Only the home computer knows, and only when its screen is offered.
    assert.equal(status.remoteUser, homeComputer && status.remoteDesktop ? 'home' : undefined);
    return status.remoteDesktop;
  };
  assert.equal(await offered(), true);
  homeComputer = true;
  assert.equal(await offered(), true, 'another device that reached the home computer');
  settings.scope = 'this-pc';
  const family = await sign('family', 'control', 'all');
  assert.equal(await offered(family), false, 'the home computer does not open its own screen');
  homeComputer = false;
  assert.equal(await offered(family), true);
  delete settings.scope;
  const page = await send('/manage/', owner);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/home\.example\.test/);
  const [device] = access.devices([]).filter(entry => entry.account === 'household');
  assert.ok(page.body.includes('<meta name="homehub-gateway-role" content="control">'));
  assert.ok(page.body.includes('<meta name="homehub-gateway-device" content="' + device.id + '">'));
  assert.ok(!page.body.includes(owner));
  // An operation reaches the Hub as its own page would send it, and never without this origin.
  const key = 'f'.repeat(32);
  const accepted = await send(restart, owner, 'POST', { ...operator, 'Idempotency-Key': key });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.location, '/api/v1/system/operations/' + 'b'.repeat(32));
  const { headers } = seen.at(-1);
  assert.deepEqual(
    [headers.origin, headers['x-homehub-client'], headers.prefer, headers['idempotency-key'], headers.cookie],
    [local, 'management', 'respond-async', key, undefined],
  );
  const count = seen.length;
  for (const origin of [undefined, settings.cloudOrigin, 'https://evil.example'])
    assert.equal(
      (await send(restart, owner, 'POST', { ...operator, ...(origin ? { Origin: origin } : { Origin: '' }) })).status,
      403,
    );
  for (const path of ['/api/v1/shortcuts/camera', '/api/v1/system/apps', '/cameras', '/manage', '/assets/home.js'])
    assert.equal((await send(path, owner)).status, 403, path);
  assert.equal(seen.length, count);
});

test('A refused login says whose key is needed and how to make another', async () => {
  const { portalPage } = await import('../platform/gateway-page.mts');
  for (const [scope, computer] of [
    ['this-pc', 'מחשב זה'],
    ['tailnet', 'מחשב הבית'],
    [undefined, 'מחשב הבית'],
  ]) {
    const page = portalPage(undefined, undefined, scope);
    assert.match(page, new RegExp('<div id="login-help" hidden><p>[^<]*המפתח של ' + computer));
    assert.match(page, /lan-account set household control all/);
    assert.ok(
      page.includes('<div class="home-tools"><button id="remote-desktop"'),
      'the first tool, beside the management',
    );
    assert.match(page, /<a id="manage"[^>]* aria-label="ניהול מערכת"[^>]* hidden>/);
    assert.match(page, /<button id="remote-desktop"[^>]* aria-label="שליטה מרחוק במחשב הבית"[^>]* hidden>/);
    assert.ok(page.includes('<meta name="homehub-home-computer" content="' + homeSettings.homeComputer + '">'));
  }
  const views = [];
  let code = 401;
  const session = createPortalSession({
    read: async () => null,
    mutate: async () => code,
    render: view => views.push(view),
  });
  await session.resume();
  await session.action('login', {});
  assert.equal(views.at(-1).refused, true);
  assert.match(views.at(-1).message, /מפתח הגישה/);
  code = 429;
  await session.action('login', {});
  assert.equal(views.at(-1).refused, false);
});

test('One device is removed from the home computer without touching the others', async t => {
  const dir = await testWorkspace(t, 'remove-device');
  let access = await gatewayAccess(dir);
  t.after(() => access.shutdown());
  const account = await access.update('set', 'household', 'control', 'camera');
  const login = (peer, remember = true) => access.login(account.name, account.accessKey, peer, 'remote', remember);
  const session = (token, peer) =>
    access.current({ headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: peer } }, 'remote');
  const phone = await login('100.80.1.21');
  const tablet = await login('100.80.1.22');
  const entries = access.devices([{ binding: 'local', path: 'local' }]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].path, null, 'its listener is not configured any more');
  assert.ok(!JSON.stringify(entries).includes(phone) && !JSON.stringify(entries).includes(tablet));
  let closed = 0;
  access.track(session(phone, '100.80.1.21'), new EventEmitter(), () => closed++);
  access.track(session(tablet, '100.80.1.22'), new EventEmitter(), () => (closed += 10));
  const { id } = entries.find(entry => entry.address === '100.80.1.21');
  assert.deepEqual(await access.remove(id), { removed: id });
  assert.equal(closed, 1, 'its open video closes at once, the other device keeps its own');
  assert.equal(session(phone, '100.80.1.21'), null);
  await assert.rejects(access.remove(id), /LAN device not found/);
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(session(phone, '100.80.1.21'), null, 'still removed after a restart');
  assert.ok(session(tablet, '100.80.1.22'));
  // Browsers that lost their cookie leave sessions behind; they never lock a new device out.
  for (let index = 0; index < 127; index++) await login('100.80.1.23', false);
  assert.equal(access.devices([]).length, 128);
  await delay(5);
  assert.ok(session(tablet, '100.80.1.22'), 'the tablet is in use');
  assert.ok(await login('100.80.1.24'));
  assert.equal(access.devices([]).length, 128);
  assert.ok(session(tablet, '100.80.1.22'));
});

test('A device is named only by known words', () => {
  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 ';
  for (const [value, expected] of [
    [windows + 'Safari/537.36', 'Chrome · Windows'],
    [windows + 'Safari/537.36 Edg/143.0.0.0', 'Edge · Windows'],
    ['Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', 'Firefox · Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1', 'Safari · iOS'],
    ['<script>alert(1)</script>', null],
    [undefined, null],
  ])
    assert.equal(deviceName(value), expected);
});

test('Gateway reservations release on close and stale handles cannot reserve after restart', async t => {
  const dir = await testWorkspace(t, 'gateway-reservations');
  const access = await gatewayAccess(dir);
  try {
    const account = await access.update('set', 'household', 'control', 'camera');
    const token = await access.login(account.name, account.accessKey, '127.0.0.1', 'binding', true);
    const req = { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: '127.0.0.1' } };
    const session = access.current(req, 'binding');
    let closed = 0;
    const streams = Array.from({ length: 96 }, () => new EventEmitter());
    for (const stream of streams)
      assert.equal(
        access.track(session, stream, () => closed++),
        true,
      );
    assert.equal(
      access.track(session, new EventEmitter(), () => closed++),
      false,
    );
    streams[0].emit('close');
    const replacement = new EventEmitter();
    assert.equal(
      access.track(session, replacement, () => closed++),
      true,
    );
    access.shutdown();
    assert.equal(closed, 96);
    assert.equal(
      access.track(session, new EventEmitter(), () => closed++),
      false,
    );
    const fresh = access.current(req, 'binding');
    assert.ok(fresh);
    assert.equal(
      access.track(fresh, { destroyed: true }, () => closed++),
      false,
    );
    assert.equal(
      access.track(fresh, new EventEmitter(), () => closed++),
      true,
    );
    access.shutdown();
    assert.equal(closed, 97);
  } finally {
    access.shutdown();
  }
});

test('Expired remembered sessions are not restored and legacy accounts retain their exact permissions', async t => {
  const dir = await testWorkspace(t, 'remembered-expiry');
  const access = await gatewayAccess(dir);
  const account = await access.update('set', 'legacy', 'view', 'camera,dreame,climate,lighting,switcher');
  const file = join(dir, 'lan-accounts.json');
  const legacy = JSON.parse(await fs.readFile(file, 'utf8'));
  delete legacy.sessions;
  await fs.writeFile(file, JSON.stringify(legacy));
  const loaded = await gatewayAccess(dir);
  assert.equal(loaded.update('list')[0].apps.includes('aircare'), false);
  const token = await loaded.login(account.name, account.accessKey, '127.0.0.1', 'binding', true);
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  data.sessions[0].expires = Date.now() - 1;
  await fs.writeFile(file, JSON.stringify(data));
  loaded.shutdown();
  const restarted = await gatewayAccess(dir);
  assert.equal(
    restarted.current(
      { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: '127.0.0.1' } },
      'binding',
    ),
    null,
  );
  restarted.shutdown();
});

test('only a voice pack may arrive slowly, and only from whoever controls the robot', async t => {
  let gateway, upstream, access;
  const directory = await testWorkspace(t, 'slow-gateway', () => {
    access?.shutdown();
    for (const server of [gateway, upstream]) {
      server?.closeAllConnections();
      server?.close();
    }
  });
  const ca = await testCertificate(directory);
  access = await gatewayAccess(directory);
  const accounts = [];
  for (const role of ['control', 'view']) accounts.push(await access.update('set', role, role, 'dreame'));
  upstream = createServer((req, res) => {
    req.resume().on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port;
  const settings = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port: 0,
    origin: '',
    homeOrigin: local,
    accepts: address => address === '127.0.0.1',
  };
  gateway = await listenGateway(settings, directory, access, { target: () => local, status: () => [] });
  settings.origin = 'https://localhost:' + gateway.address().port;
  /** Sends the beginning of a request. Its answer is a status, or nothing when the connection was cut. */
  const begin = async (path, cookie, headers = {}) => {
    const arrived = once(gateway, 'request');
    const req = request(settings.origin + path, {
      ca,
      family: 4,
      agent: false,
      method: 'POST',
      headers: { Origin: settings.origin, 'Content-Length': 2, ...(cookie && { Cookie: cookie }), ...headers },
    });
    const answer = new Promise(done => {
      req.on('response', res => done({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0].split(';')[0] }));
      req.on('error', () => done(undefined));
    });
    req.write('{');
    await arrived;
    return { answer, finish: () => req.end('}') };
  };
  const cookies = [];
  for (const { name, accessKey } of accounts) {
    const body = JSON.stringify({ name, key: accessKey });
    const response = await new Promise((done, fail) => {
      const headers = {
        Origin: settings.origin,
        'X-HomeHub-LAN': 'portal',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      request(settings.origin + '/session', { ca, family: 4, agent: false, method: 'POST', headers }, done)
        .on('error', fail)
        .end(body);
    });
    response.resume();
    cookies.push(response.headers['set-cookie'][0].split(';')[0]);
  }
  const [control, view] = cookies;
  const voice = '/apps/dreame/api/v1/devices/a8ca7f58-93e9-40af-b467-995639bba9b8/voice/';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pack = await begin(voice + 'custom', control);
  const command = await begin(voice + 'official', control);
  const login = await begin('/session', undefined, {
    'X-HomeHub-LAN': 'portal',
    'Content-Type': 'application/json',
  });
  assert.equal((await (await begin(voice + 'custom', view)).answer).status, 403);
  t.mock.timers.tick(15000);
  assert.equal(await command.answer, undefined, 'a slow command is cut');
  assert.equal(await login.answer, undefined, 'a slow login is cut');
  pack.finish();
  assert.equal((await pack.answer).status, 200);
});

test('AirCare mount forwards only enrolled-device operations, scoped cookie and required header', async t => {
  let gateway, upstream, access;
  const dir = await testWorkspace(t, 'aircare-gateway', () => {
    access?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    upstream?.closeAllConnections();
    upstream?.close();
  });
  const ca = await testCertificate(dir);
  access = await gatewayAccess(dir);
  const operator = await access.update('set', 'operator', 'control', 'aircare');
  const viewer = await access.update('set', 'viewer', 'view', 'aircare');
  const excluded = await access.update('set', 'excluded', 'control', 'camera');
  const seen = [];
  upstream = createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    if (req.url === '/') {
      const body =
        '<html><head><link rel="stylesheet" href="./assets/presentation.css"></head><body><script src="./assets/app.js"></script></body></html>';
      return res
        .writeHead(200, {
          'Content-Type': 'text/html',
          'Set-Cookie': 'homehub_aircare=local_session; Path=/; HttpOnly; SameSite=Strict',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        })
        .end(body);
    }
    if (req.url === '/assets/app.js')
      return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('export const ready = true;');
    if (req.url === '/assets/presentation.css')
      return res.writeHead(200, { 'Content-Type': 'text/css' }).end('body { margin: 0; }');
    if (
      req.url.startsWith('/api/') &&
      (req.headers.cookie !== 'homehub_aircare=local_session' || req.headers['x-aircare-client'] !== 'web')
    )
      return res.writeHead(401).end();
    if (req.url === '/api/devices?viewing=first')
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ devices: [{ id: 'aabbccdd', availability: 'offline', controls: [] }] }));
    if (req.url === '/api/devices/aabbccdd/refresh')
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ id: 'aabbccdd', availability: 'online', controls: ['power'] }));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port;
  const settings = {
    address: '127.0.0.1',
    hostname: 'localhost',
    port: 0,
    origin: '',
    homeOrigin: local,
    cloudOrigin: 'https://home.example.test',
    accepts: p => p === '127.0.0.1',
  };
  gateway = await listenGateway(settings, dir, access, { target: () => local, status: ids => ids });
  settings.origin = 'https://localhost:' + gateway.address().port;
  const send = (path, method = 'GET', cookie = '', body, extra = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        settings.origin + path,
        {
          ca,
          family: 4,
          agent: false,
          method,
          headers: {
            Origin: settings.origin,
            Cookie: cookie,
            'X-AirCare-Client': 'web',
            'Sec-Fetch-Site': 'same-origin',
            ...(body !== undefined && {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            }),
            ...extra,
          },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  async function login(account) {
    const reply = await send(
      '/session',
      'POST',
      '',
      JSON.stringify({ name: account.name, key: account.accessKey, remember: true }),
      { 'X-HomeHub-LAN': 'portal' },
    );
    assert.equal(reply.status, 200);
    assert.match(reply.headers['set-cookie'][0], /Max-Age=31536000; Secure; HttpOnly; SameSite=Strict/);
    return reply.headers['set-cookie'][0].split(';')[0];
  }
  const op = await login(operator),
    view = await login(viewer),
    denied = await login(excluded);
  const mount = '/apps/aircare';
  assert.equal((await send(mount + '/')).status, 401);
  assert.equal((await send(mount + '/', 'GET', denied)).status, 403);
  const page = await send(mount + '/', 'GET', op);
  assert.equal(page.status, 200);
  assert.match(page.body, /name="homehub-gateway-role" content="control"/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/home\.example\.test/);
  assert.match(
    page.headers['set-cookie'][0],
    /^__Secure-hh-homehub_aircare=local_session; Path=\/apps\/aircare\/; Secure; HttpOnly; SameSite=Strict$/,
  );
  const cookie = op + '; ' + page.headers['set-cookie'][0].split(';')[0];
  const viewerPage = await send(mount + '/', 'GET', view);
  assert.match(viewerPage.body, /content="view"/);
  const vc = view + '; ' + viewerPage.headers['set-cookie'][0].split(';')[0];
  for (const [attribute, path, mime] of [
    ['src', './assets/app.js', 'text/javascript'],
    ['href', './assets/presentation.css', 'text/css'],
  ]) {
    assert.ok(viewerPage.body.includes(`${attribute}="${path}"`));
    const url = new URL(path, settings.origin + mount + '/');
    const asset = await send(url.pathname, 'GET', vc);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-type'], mime);
  }
  assert.equal((await send('/assets/app.js', 'GET', vc)).status, 403);
  for (const route of ['/api/devices?viewing=first', '/api/devices/aabbccdd/history'])
    assert.equal((await send(mount + route, 'GET', vc)).status, 200);
  for (const route of ['/api/devices/aabbccdd/refresh', '/api/devices/aabbccdd/command']) {
    assert.equal((await send(mount + route, 'POST', cookie, '{}')).status, 200);
    assert.equal((await send(mount + route, 'POST', vc, '{}')).status, 403);
  }
  const stale = await send(mount + '/api/devices?viewing=first', 'GET', cookie);
  assert.equal(JSON.parse(stale.body).devices[0].availability, 'offline');
  const refreshed = await send(mount + '/api/devices/aabbccdd/refresh', 'POST', cookie, '{}');
  assert.equal(JSON.parse(refreshed.body).availability, 'online');
  // Whoever controls the purifiers also adds, names and removes them from here.
  for (const [method, route] of [
    ['POST', '/api/devices'],
    ['PATCH', '/api/devices/aabbccdd'],
    ['DELETE', '/api/devices/aabbccdd'],
    ['GET', '/api/xiaomi'],
    ['POST', '/api/xiaomi/password'],
  ]) {
    const body = method === 'GET' ? undefined : '{}';
    const before = seen.length;
    assert.equal((await send(mount + route, method, vc, body)).status, 403, 'view ' + method + ' ' + route);
    assert.equal(seen.length, before);
    assert.equal((await send(mount + route, method, cookie, body)).status, 200, method + ' ' + route);
  }
  const count = seen.length;
  for (const [method, route] of [
    ['POST', '/api/devices/aabbccdd/scheduled-command'],
    ['POST', '/api/devices/invalid/command'],
    ['GET', '/api/devices/aabbccdd/command'],
  ]) {
    assert.equal(
      (await send(mount + route, method, cookie, method === 'GET' ? undefined : '{}')).status,
      403,
      method + ' ' + route,
    );
  }
  assert.equal(
    (
      await send(mount + '/api/devices', 'GET', cookie, undefined, {
        Origin: 'https://home.example.test',
        'Sec-Fetch-Site': 'same-site',
      })
    ).status,
    403,
  );
  assert.equal(seen.length, count);
  assert.ok(
    seen.some(
      r =>
        r.url === '/api/devices/aabbccdd/command' &&
        r.headers.origin === local &&
        r.headers.cookie === 'homehub_aircare=local_session',
    ),
  );
  assert.equal((await send('/logout', 'POST', op, '{}', { 'X-HomeHub-LAN': 'portal' })).status, 200);
  assert.equal((await send(mount + '/api/devices', 'GET', cookie)).status, 401);
});

// The portal controller is the exact module served by the Gateway; these tests
// do not depend on Chromium, real credentials, or a wall-clock race.
const { readJson } = await import('../shared/ui/bounded-json.js');
const { createPortalSession, decodePortalStatus } = await import('../platform/portal-session.mjs');
const validPortalStatus = () => ({
  apiVersion: 1,
  role: 'control',
  manage: false,
  remoteDesktop: false,
  apps: [
    { id: 'camera', label: 'Camera', status: 'ready', available: true, url: '/apps/camera/cameras/' },
    { id: 'lighting', label: 'Lighting', status: 'degraded', available: false, url: '/apps/lighting/' },
  ],
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
test('portal status decoder rejects unsafe routes, duplicate IDs and malformed permission data', () => {
  const status = validPortalStatus();
  assert.deepEqual(decodePortalStatus(status), status);
  assert.equal(decodePortalStatus({ ...status, manage: true }).manage, true);
  assert.equal(decodePortalStatus({ ...status, manage: 'yes' }).manage, false);
  assert.equal(decodePortalStatus({ ...status, remoteDesktop: true }).remoteDesktop, true);
  // A gateway from before the button does not send the field.
  assert.equal(decodePortalStatus({ ...status, remoteDesktop: undefined }).remoteDesktop, false);
  for (const value of [
    null,
    { ...status, role: 'admin' },
    { ...status, apiVersion: 2 },
    { ...status, apps: [status.apps[0], status.apps[0]] },
    ...['https://evil.example/', '//evil.example/', '/apps/camera/../lighting/', '/apps/camera/cameras/?x=1'].map(
      url => ({ ...status, apps: [{ ...status.apps[0], url }] }),
    ),
    { ...status, apps: [{ ...status.apps[0], available: 'false' }] },
  ])
    assert.throws(() => decodePortalStatus(value));
});
test('portal logout fences a delayed status result and serializes authentication mutations', async () => {
  const views = [],
    late = deferred(),
    logout = deferred();
  let reads = 0,
    signal;
  const session = createPortalSession({
    read: async s => {
      signal = s;
      return ++reads === 1 ? validPortalStatus() : late.promise;
    },
    mutate: () => logout.promise,
    render: view => views.push(view.kind),
  });
  await session.resume();
  const pending = session.tick();
  const action = session.action('logout', {});
  assert.equal(signal.aborted, true);
  assert.equal(await session.action('logout', {}), false);
  assert.equal(await session.action('login', {}), false);
  logout.resolve(200);
  await action;
  late.resolve(validPortalStatus());
  await pending;
  assert.deepEqual(views, ['loading', 'authenticated', 'mutating', 'guest']);
});
test('portal failed logout remains fenced through polling and page restoration', async () => {
  const views = [];
  let reads = 0,
    attempts = 0;
  const session = createPortalSession({
    read: async () => {
      reads++;
      return validPortalStatus();
    },
    mutate: async () => (++attempts === 1 ? 503 : 401),
    render: v => views.push(v.kind),
  });
  await session.resume();
  await session.action('logout', {});
  await session.tick();
  session.suspend();
  await session.resume();
  assert.equal(reads, 1);
  assert.equal(views.at(-1), 'logoutFailed');
  await session.action('logout', {});
  assert.equal(views.at(-1), 'guest');
  assert.equal(attempts, 2);
});
test('portal page suspension fences old reads and restores only fresh authorization', async () => {
  const views = [],
    old = deferred();
  let reads = 0;
  const session = createPortalSession({
    read: async () => (++reads === 1 ? old.promise : null),
    mutate: async () => 200,
    render: v => views.push(v.kind),
  });
  const pending = session.resume();
  session.suspend();
  await session.resume();
  old.resolve(validPortalStatus());
  await pending;
  assert.deepEqual(views, ['loading', 'suspended', 'loading', 'guest']);
});
test('portal hides controls on failed status and recovers without repeating an action', async () => {
  const views = [];
  let reads = 0,
    mutations = 0;
  const session = createPortalSession({
    read: async () => {
      if ([2, 4, 5].includes(++reads)) throw Error('offline');
      return validPortalStatus();
    },
    mutate: async () => {
      mutations++;
      return 200;
    },
    render: v => views.push(v.kind),
  });
  await session.resume();
  await session.tick();
  await session.tick();
  assert.deepEqual(views, ['loading', 'authenticated', 'authenticated']);
  await session.tick();
  assert.equal(views.length, 3);
  await session.tick();
  await session.tick();
  assert.deepEqual(views.slice(3), ['unavailable', 'authenticated']);
  assert.equal(mutations, 0);
});
test('portal page restoration waits for an in-flight login without sending another mutation', async () => {
  const views = [],
    login = deferred();
  let reads = 0,
    mutations = 0;
  const session = createPortalSession({
    read: async () => (++reads === 1 ? null : validPortalStatus()),
    mutate: () => {
      mutations++;
      return login.promise;
    },
    render: v => views.push(v.kind),
  });
  await session.resume();
  const pending = session.action('login', {});
  session.suspend();
  await session.resume();
  assert.equal(reads, 1);
  assert.equal(views.at(-1), 'mutating');
  login.resolve(200);
  await pending;
  assert.equal(views.at(-1), 'authenticated');
  assert.equal(mutations, 1);
});

test('portal permits explicit logout while a previously authenticated status is unavailable', async () => {
  let reads = 0,
    mutations = 0,
    view;
  const session = createPortalSession({
    read: async () => {
      if (++reads === 1) return validPortalStatus();
      throw Error('offline');
    },
    mutate: async () => {
      mutations++;
      return 200;
    },
    render: v => {
      view = v;
    },
  });
  await session.resume();
  await session.tick();
  await session.tick();
  assert.equal(view.kind, 'unavailable');
  assert.equal(view.canLogout, true);
  assert.equal(await session.action('login', {}), false);
  assert.equal(await session.action('logout', {}), true);
  assert.equal(view.kind, 'guest');
  assert.equal(mutations, 1);
});
test('portal stops waiting for a module import at cancellation and handles its late rejection', async () => {
  const { waitForPortalTask } = await import('../platform/portal-session.mjs');
  const controller = new AbortController(),
    late = deferred();
  const waiting = waitForPortalTask(late.promise, controller.signal);
  controller.abort(new Error('deadline'));
  await assert.rejects(waiting, /deadline/);
  late.reject(Error('late import failure'));
  await Promise.resolve();
  assert.equal(await waitForPortalTask(Promise.resolve('ready'), new AbortController().signal), 'ready');
});
test('portal page wiring does not publish a login completed after pagehide until pageshow', async () => {
  const { script } = await import('../platform/gateway-page.mts');
  const portal = await import('../platform/portal-session.mjs');
  const events = new Map(),
    renderings = [];
  let reads = 0;
  const loginReply = deferred();
  const nodes = new Map(
    [
      '#theme',
      '#login',
      '#login-help',
      '#manage',
      '#logout',
      '#gateway-route',
      '#notice',
      '#apps',
      '#home-shortcuts',
    ].map(id => [
      id,
      {
        hidden: true,
        disabled: false,
        addEventListener: (name, fn) => events.set(id + ':' + name, fn),
      },
    ]),
  );
  const login = nodes.get('#login');
  login.elements = { key: { value: 'key' } };
  login.querySelector = () => ({ disabled: false });
  const window = { addEventListener: (name, fn) => events.set(name, fn) };
  window.parent = window;
  const document = { querySelector: id => nodes.get(id), addEventListener: () => {}, hidden: false };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const context = {
    ...portal,
    readJson,
    createRemoteDesktop: () => ({ allow() {} }),
    window,
    document,
    AbortSignal,
    FormData: class {
      get() {
        return 'value';
      }
      has() {
        return true;
      }
    },
    setInterval: () => 0,
    loadDashboard: async () => ({ renderDashboard: rows => renderings.push(rows) }),
    fetch: async path =>
      path === '/session'
        ? loginReply.promise
        : ++reads === 1
          ? { status: 401, ok: false }
          : Response.json(validPortalStatus()),
  };
  runInNewContext(
    script
      .replace(/^import .*(?:portal-(?:session|json)|remote-desktop)\.js';$/gm, '')
      .replace("import('/assets/gateway-home.js')", 'loadDashboard()'),
    context,
  );
  await flush();
  assert.equal(login.hidden, false);
  events.get('#login:submit')({ preventDefault() {} });
  events.get('pagehide')();
  loginReply.resolve({ status: 200, ok: true });
  await flush();
  assert.equal(reads, 1);
  assert.equal(nodes.get('#apps').hidden, true);
  assert.equal(renderings.length, 0);
  events.get('pageshow')({ persisted: true });
  await flush();
  assert.equal(reads, 2);
  assert.equal(nodes.get('#apps').hidden, false);
  assert.deepEqual(renderings.at(-1), validPortalStatus().apps);
});

test('portal reports a failed signed dashboard load without switching versions or reloading', async () => {
  const { script } = await import('../platform/gateway-page.mts');
  const portal = await import('../platform/portal-session.mjs');
  const nodes = new Map(
    [
      '#theme',
      '#login',
      '#login-help',
      '#manage',
      '#logout',
      '#gateway-route',
      '#notice',
      '#apps',
      '#home-shortcuts',
    ].map(id => [
      id,
      {
        hidden: true,
        disabled: false,
        addEventListener() {},
      },
    ]),
  );
  nodes.get('#login').querySelector = () => ({ disabled: false });
  const base = '/ui/' + 'a'.repeat(64) + '/';
  const window = { addEventListener() {} };
  window.parent = window;
  const attempted = [];
  const document = {
    querySelector: id => (id === 'meta[name="homehub-dashboard"]' ? { content: base } : nodes.get(id)),
    addEventListener() {},
    hidden: false,
  };
  const context = {
    ...portal,
    readJson,
    createRemoteDesktop: () => ({ allow() {} }),
    window,
    document,
    AbortSignal,
    setInterval: () => 0,
    loadDashboard: async path => {
      attempted.push(path);
      throw new Error('retired release');
    },
    fetch: async () => Response.json(validPortalStatus()),
  };
  runInNewContext(
    script
      .replace(/^import .*(?:portal-(?:session|json)|remote-desktop)\.js';$/gm, '')
      .replace("import(dashboardBase + 'gateway-home.js')", "loadDashboard(dashboardBase + 'gateway-home.js')")
      .replace("import('/assets/gateway-home.js')", "loadDashboard('/assets/gateway-home.js')"),
    context,
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempted, [base + 'gateway-home.js']);
  assert.equal(nodes.get('#apps').hidden, true);
  assert.match(nodes.get('#notice').textContent, /רעננו את הדף ידנית/);
});

test('Cloud artifact verifies actual navigation paths, manifest icons and generated configuration', async t => {
  const { verifyCloudArtifact } = await import('../scripts/cloud-web-artifact.mts');
  const folder = await testWorkspace(t, 'cloud-artifact');
  const config = join(folder, 'config.json');
  await fs.writeFile(
    config,
    JSON.stringify({
      cloudOrigin: 'https://home.example.test',
      gateways: { local: 'https://home-lan.example.test:38739', remote: 'https://home-remote.example.test:38739' },
    }),
  );
  const { readCloudConfig } = await import('../scripts/build-cloud-web.mts');
  const origins = await readCloudConfig(config);
  const output = await buildCloudWeb(config, folder);
  const receipt = await verifyCloudArtifact(output, origins);
  await assert.rejects(
    verifyCloudArtifact(output, { ...origins, preferredOrder: ['remote', 'local'] }),
    /configuration mismatch/,
  );
  await assert.rejects(
    verifyCloudArtifact(output, { ...origins, gateways: { local: origins.gateways.local } }),
    /configuration mismatch/,
  );
  assert.equal(Object.keys(receipt).length, 13);
  const edits = [
    ['index.html', bytes => bytes.toString().replace('/site.js', '/missing.js'), /public path/],
    [
      'homehub.webmanifest',
      bytes => bytes.toString().replace('"start_url": "/"', '"start_url": "/missing"'),
      /install manifest/,
    ],
    [
      'homehub-192.png',
      bytes => {
        const altered = Buffer.from(bytes);
        altered.writeUInt32BE(512, 16);
        return altered;
      },
      /cloud icon/,
    ],
    ['site-config.js', bytes => bytes.toString().replace('38739', '38740'), /configuration mismatch/],
    ['_headers', bytes => bytes.toString().replace('frame-ancestors', 'unsafe-ancestors'), /configuration mismatch/],
    ['site.js', bytes => bytes.toString().replace('./site-config.js', './missing.js'), /configuration import/],
    ['site.js', bytes => bytes.toString().replace('./connection-paths.js', './missing.js'), /configuration import/],
    [
      'connection-paths.js',
      bytes => bytes.toString().replace('./site-config.js', './missing.js'),
      /configuration import/,
    ],
  ];
  for (const [name, edit, error] of edits) {
    const file = join(output, name);
    const original = await fs.readFile(file);
    await fs.writeFile(file, edit(original));
    await assert.rejects(verifyCloudArtifact(output, origins), error);
    await fs.writeFile(file, original);
  }
  assert.deepEqual(await verifyCloudArtifact(output, origins), receipt);
});

test('Cloud upload snapshot refuses changed public bytes even when filenames are unchanged', async t => {
  const { snapshotPublicFiles } = await import('../scripts/cloud-web-artifact.mts');
  const folder = await testWorkspace(t, 'cloud-snapshot');
  const config = join(folder, 'config.json');
  await fs.writeFile(
    config,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://home-lan.example.test:38739' }),
  );
  await buildCloudWeb(config, folder, async (output, _origins, receipt) => {
    const file = join(output, 'site.js');
    const original = await fs.readFile(file);
    await fs.appendFile(file, '\n// changed after build\n');
    await assert.rejects(snapshotPublicFiles(output, join(folder, 'rejected'), receipt), /changed after verification/);
    await assert.rejects(fs.stat(join(folder, 'rejected')), { code: 'ENOENT' });
    await fs.writeFile(file, original);
    await snapshotPublicFiles(output, join(folder, 'accepted'), receipt);
    assert.deepEqual(await fs.readFile(join(folder, 'accepted', 'site.js')), original);
  });
});

test('Gateway closes the old trust boundary before loading a different certificate source', async () => {
  let config = { address: '192.168.1.20', origin: 'https://hub.example.test:38739', subnets: ['192.168.1.0/24'] };
  let fail = false,
    revocations = 0,
    closed = 0;
  const listener = () =>
    Object.assign(new EventEmitter(), {
      listening: true,
      setSecureContext() {},
      close() {
        this.listening = false;
        closed++;
      },
      closeAllConnections() {},
    });
  const host = gatewayHost(
    enabled => {
      enabled(true);
      return config;
    },
    () => {
      if (fail) throw new Error('invalid new certificate');
      return { options: {}, expiresAt: new Date(Date.now() + 86400000).toISOString() };
    },
    listener,
    () => {
      revocations++;
    },
    () => {},
  );
  const now = Date.now();
  await host.tick(now);
  assert.equal(host.status().listening, true);
  const before = revocations;
  config = { ...config, tlsSource: 'acme' };
  fail = true;
  await host.tick(now + 31000);
  assert.equal(host.status().listening, false);
  assert.equal(host.status().certificateSource, null);
  assert.equal(host.status().certificateExpiresAt, null);
  assert.equal(host.status().error, 'lanStartupFailed');
  assert.equal(revocations, before + 1);
  assert.equal(closed, 1);
  host.shutdown();
});

test('Gateway removes stale certificate status when its configuration becomes invalid', async () => {
  let invalid = false;
  const config = { address: '192.168.1.20', origin: 'https://hub.example.test:38739', subnets: ['192.168.1.0/24'] };
  const host = gatewayHost(
    enabled => {
      enabled(true);
      if (invalid) throw new Error('invalid config');
      return config;
    },
    () => ({ options: {}, expiresAt: new Date(Date.now() + 86400000).toISOString() }),
    () =>
      Object.assign(new EventEmitter(), {
        listening: true,
        close() {
          this.listening = false;
        },
        closeAllConnections() {},
      }),
    () => {},
    () => {},
  );
  const now = Date.now();
  await host.tick(now);
  invalid = true;
  await host.tick(now + 31000);
  assert.equal(host.status().enabled, true);
  assert.equal(host.status().listening, false);
  assert.equal(host.status().origin, undefined);
  assert.equal(host.status().certificateSource, null);
  assert.equal(host.status().certificateExpiresAt, null);
  host.shutdown();
});

const tailnetConfig = {
  enabled: true,
  scope: 'tailnet',
  address: '100.80.1.20',
  hostname: 'hub.example-tailnet.ts.net',
  port: 38739,
  subnets: ['100.80.1.21/32', '100.80.1.22/32'],
  interfaceName: 'Tailscale',
  tlsSource: 'tailscale',
};

test('Tailnet policy is opt-in, permits only exact configured peers and rejects ambiguous network settings', () => {
  const settings = gatewaySettings(tailnetConfig);
  assert.equal(settings.origin, 'https://hub.example-tailnet.ts.net:38739');
  assert.equal(settings.scope, 'tailnet');
  assert.equal(settings.cloudOrigin, undefined);
  for (const peer of ['100.80.1.21', '100.80.1.22']) assert.equal(settings.accepts(peer), true);
  for (const peer of ['100.80.1.20', '100.80.1.23', '192.168.1.21', '127.0.0.1', '::ffff:100.80.1.21', undefined])
    assert.equal(settings.accepts(peer), false);
  for (const edit of [
    { scope: undefined },
    { scope: 'lan' },
    { scope: 'this-pc' },
    { address: '192.168.1.20' },
    { address: '0.0.0.0' },
    { address: '100.100.100.100' },
    { address: '100.100.0.1' },
    { address: '100.115.92.1' },
    { subnets: ['100.64.0.0/10'] },
    { subnets: ['100.80.1.0/24'] },
    { subnets: ['100.100.100.100/32'] },
    { subnets: ['192.168.1.21/32'] },
    { subnets: [] },
    { subnets: ['100.80.1.21/32', '100.80.1.21/32'] },
    { hostname: 'hub.ts.net' },
    { hostname: 'hub.example-tailnet.ts.net.evil.test' },
    { hostname: '100.80.1.20' },
    { hostname: 'hub..ts.net' },
    { tlsSource: undefined },
    { tlsSource: 'acme' },
    { interfaceName: undefined },
    { interfaceName: 'Tailscale\n' },
    { cloudOrigin: 'https://other.example-tailnet.ts.net' },
  ])
    assert.throws(() => gatewaySettings({ ...tailnetConfig, ...edit }));
  assert.throws(() => gatewaySettings(tailnetConfig, [38739]));
  assert.throws(() =>
    gatewaySettings({
      ...tailnetConfig,
      scope: 'lan',
      address: '192.168.1.20',
      hostname: 'hub.home.arpa',
      subnets: ['192.168.1.0/24'],
    }),
  );
  // Existing LAN and loopback scopes cannot opt into Tailscale TLS.
  assert.throws(() =>
    gatewaySettings({
      enabled: true,
      address: '192.168.1.20',
      hostname: 'hub.home.arpa',
      port: 38739,
      subnets: ['192.168.1.0/24'],
      tlsSource: 'tailscale',
    }),
  );
});

test('Tailnet interface validation fails closed when the selected local address disappears', async () => {
  const { verifyGatewayInterface } = await import('../platform/gateway-network.mts');
  const settings = gatewaySettings(tailnetConfig);
  const info = { address: settings.address, family: 'IPv4', internal: false };
  assert.doesNotThrow(() => verifyGatewayInterface(settings, { Tailscale: [info] }));
  for (const interfaces of [
    {},
    { Ethernet: [info] },
    { Tailscale: [{ ...info, address: '100.80.1.50' }] },
    { Tailscale: [{ ...info, internal: true }] },
    { Tailscale: [{ ...info, family: 'IPv6' }] },
  ]) {
    assert.throws(() => verifyGatewayInterface(settings, interfaces), /not assigned/);
  }
  let interfaces = { Tailscale: [info] },
    closed = 0;
  const host = gatewayHost(
    enabled => {
      enabled(true);
      verifyGatewayInterface(settings, interfaces);
      return settings;
    },
    () => ({ options: {}, expiresAt: new Date(Date.now() + 86400000).toISOString() }),
    () =>
      Object.assign(new EventEmitter(), {
        listening: true,
        close() {
          this.listening = false;
          closed++;
        },
        closeAllConnections() {},
      }),
    () => {},
    () => {},
  );
  const now = Date.now();
  await host.tick(now);
  assert.equal(host.status().scope, 'tailnet');
  assert.equal(host.status().listening, true);
  interfaces = { Ethernet: [info] };
  await host.tick(now + 31000);
  assert.equal(host.status().listening, false);
  assert.equal(closed, 1);
  assert.equal(host.status().error, 'lanStartupFailed');
  interfaces = { Tailscale: [info] };
  await host.tick(now + 35000);
  assert.equal(host.status().listening, true);
  host.shutdown();
});

test('Session binding names the listener and its network, not its allowed devices, and fences other peers and interfaces', async t => {
  const settings = gatewaySettings(tailnetConfig, [], 'remote');
  // Allowed devices are enforced on every request; changing the list must not sign everyone out.
  assert.equal(
    gatewayBinding(settings),
    gatewayBinding(gatewaySettings({ ...tailnetConfig, subnets: [tailnetConfig.subnets[0]] }, [], 'remote')),
  );
  assert.equal(
    gatewayBinding(settings),
    gatewayBinding(gatewaySettings({ ...tailnetConfig, subnets: [...tailnetConfig.subnets].reverse() }, [], 'remote')),
  );
  // The certificate source is part of the trust boundary only.
  assert.equal(gatewayBinding(settings), gatewayBinding({ ...settings, tlsSource: 'acme' }));
  assert.notEqual(gatewayBinding(settings), gatewayBinding({ ...settings, interfaceName: 'Ethernet' }));
  assert.notEqual(gatewayBinding(settings), gatewayBinding({ ...settings, id: 'local' }));
  assert.notEqual(gatewayBinding(settings), gatewayBinding({ ...settings, scope: 'lan' }));
  assert.notEqual(gatewayBinding(settings), gatewayBinding({ ...settings, cloudOrigin: 'https://home.example.test' }));
  assert.equal(JSON.parse(gatewayBinding(settings))[0], 'gateway-binding-v2');
  const common = gatewayBinding({ ...settings, id: 'local', scope: 'lan', interfaceName: undefined });
  const folder = await testWorkspace(t, 'tailnet-binding');
  const access = await gatewayAccess(folder);
  t.after(() => access.shutdown());
  const account = await access.update('set', 'viewer', 'view', 'camera');
  const binding = gatewayBinding(settings);
  const peer = '100.80.1.21';
  const token = await access.login(account.name, account.accessKey, peer, binding, true);
  const req = { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: peer } };
  assert.ok(access.current(req, binding));
  assert.equal(access.current(req, JSON.stringify(common)), null);
  assert.equal(access.current(req, gatewayBinding({ ...settings, interfaceName: 'Ethernet' })), null);
  assert.equal(access.current({ ...req, socket: { remoteAddress: '100.80.1.22' } }, binding), null);
  await access.end(access.current(req, binding).id);
});

test(
  'Tailnet gateway ignores forged forwarding headers and rejects the actual unauthorized TCP peer',
  { timeout: 30000 },
  async t => {
    let server;
    const folder = await testWorkspace(t, 'tailnet-headers', () => {
      server?.closeAllConnections();
      server?.close();
    });
    const ca = await testCertificate(folder);
    const access = await gatewayAccess(folder);
    const settings = gatewaySettings(tailnetConfig);
    let targets = 0;
    // Only substitute the bind address for a portable HTTPS transport test. Keep the actual tailnet peer policy.
    server = await listenGateway(
      { ...settings, address: '127.0.0.1', port: 0, homeOrigin: 'http://127.0.0.1:38732' },
      folder,
      access,
      {
        target: () => {
          targets++;
          return null;
        },
        status: () => [],
      },
      (await gatewayTls(folder, 'localhost')).options,
    );
    const status = await new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          ca,
          servername: 'localhost',
          agent: false,
          headers: {
            Host: new URL(settings.origin).host,
            'X-Forwarded-For': '100.80.1.21',
            'X-Forwarded-Host': new URL(settings.origin).host,
            Forwarded: 'for=100.80.1.21;proto=https',
            'Tailscale-User-Login': 'viewer',
          },
        },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
    assert.equal(targets, 0);
  },
);

test(
  'Tailnet configuration rejects unavailable or untrusted certificates and conflicting installed ports without changing LAN settings',
  { timeout: 30000 },
  async t => {
    const { configureTailnet } = await import('../scripts/configure-tailnet.mts');
    const folder = await testWorkspace(t, 'tailnet-config');
    const options = {
      directory: folder,
      address: tailnetConfig.address,
      hostname: tailnetConfig.hostname,
      port: tailnetConfig.port,
      interfaceName: tailnetConfig.interfaceName,
      peers: ['100.80.1.21'],
      interfaces: { Tailscale: [{ address: tailnetConfig.address, family: 'IPv4', internal: false }] },
    };
    await assert.rejects(configureTailnet({ ...options, peers: ['100.64.0.0/10'] }), /exact peer/);
    await assert.rejects(configureTailnet({ ...options, interfaces: {} }), /not assigned/);
    // A legacy certificate with the right hostname must never act as fallback for a tailnet certificate.
    await testCertificate(folder, 'DNS:' + options.hostname);
    await assert.rejects(configureTailnet(options), { code: 'ENOENT' });
    await fs.copyFile(join(folder, 'lan-cert.pem'), join(folder, 'tailnet-cert.pem'));
    await fs.copyFile(join(folder, 'lan-key.pem'), join(folder, 'tailnet-key.pem'));
    await assert.rejects(configureTailnet(options), /Incomplete managed ACME certificate chain/);
    await fs.writeFile(join(folder, 'homehub.json'), JSON.stringify({ ports: { hub: options.port } }));
    await assert.rejects(configureTailnet(options), /port or subnets/);
    assert.equal((await fs.readdir(folder)).includes('gateways.json'), false);
  },
);

const tailscaleOutput = {
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net',
  CertDomains: ['hub.tail1234.ts.net'],
  CurrentTailnet: { MagicDNSEnabled: true },
  Self: {
    HostName: 'hub',
    DNSName: 'hub.tail1234.ts.net.',
    TailscaleIPs: ['100.80.1.20', 'fd7a:115c:a1e0::1'],
    Online: true,
  },
  Peer: {
    'nodekey:a': {
      HostName: 'Pixel',
      DNSName: 'pixel.tail1234.ts.net.',
      OS: 'android',
      TailscaleIPs: ['100.80.1.21'],
      Online: true,
      CurAddr: '203.0.113.5:41641',
      Relay: 'fra',
    },
    'nodekey:b': {
      HostName: 'laptop',
      DNSName: 'laptop.tail1234.ts.net.',
      OS: 'windows',
      TailscaleIPs: ['100.80.1.22'],
      Online: true,
      Active: true,
      CurAddr: '',
      Relay: 'ams',
    },
    'nodekey:d': {
      HostName: 'tablet',
      DNSName: 'tablet.tail1234.ts.net.',
      OS: 'android',
      TailscaleIPs: ['100.80.1.24'],
      Online: true,
      Active: false,
      CurAddr: '',
      Relay: 'fra',
    },
    'nodekey:c': {
      HostName: 'laptop',
      DNSName: 'laptop-2.tail1234.ts.net.',
      OS: 'linux',
      TailscaleIPs: ['100.80.1.23'],
      Online: false,
    },
  },
};
const tailscaleAdapters = {
  Tailscale: [{ address: '100.80.1.20', family: 'IPv4', internal: false }],
  Ethernet: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
};

test('Tailnet setup plans only from live Tailscale facts and exact named clients', async () => {
  const { readTailscaleStatus, planTailnet, resolvePeers, firewallScript, remoteGateway } =
    await import('../scripts/tailnet-setup.mts');
  const status = readTailscaleStatus(structuredClone(tailscaleOutput));
  assert.equal(status.self.name, 'hub.tail1234.ts.net');
  assert.equal(status.self.address, '100.80.1.20');
  const plan = planTailnet({
    status,
    requested: ['pixel', '100.80.1.22'],
    interfaces: tailscaleAdapters,
    tls: 'tailscale',
  });
  assert.deepEqual(plan, {
    address: '100.80.1.20',
    hostname: 'hub.tail1234.ts.net',
    port: 38739,
    interfaceName: 'Tailscale',
    peers: ['100.80.1.21', '100.80.1.22'],
    tlsSource: 'tailscale',
  });
  // The plan must be accepted by the real gateway policy, so setup can never write a file the gateway refuses.
  const policy = value =>
    gatewaySettings(
      {
        enabled: true,
        scope: 'tailnet',
        address: value.address,
        hostname: value.hostname,
        port: value.port,
        interfaceName: value.interfaceName,
        tlsSource: value.tlsSource,
        ...(value.cloudOrigin && { cloudOrigin: value.cloudOrigin }),
        subnets: value.peers.map(peer => peer + '/32'),
      },
      [],
      'remote',
    );
  assert.ok(policy(plan));
  assert.deepEqual(
    planTailnet({
      status,
      requested: ['pixel'],
      interfaces: tailscaleAdapters,
      existing: ['100.80.1.22'],
      tls: 'tailscale',
    }).peers,
    ['100.80.1.22', '100.80.1.21'],
  );
  // The default: the site's sibling name and port from the cloud configuration, with its ACME certificate.
  const remote = remoteGateway({
    cloudOrigin: 'https://home.example.test',
    gateways: { local: 'https://home-lan.example.test:38739', remote: 'https://home-remote.example.test:38740' },
  });
  assert.deepEqual(remote, {
    hostname: 'home-remote.example.test',
    port: 38740,
    cloudOrigin: 'https://home.example.test',
  });
  const acme = planTailnet({ status, requested: ['pixel'], interfaces: tailscaleAdapters, remote });
  assert.deepEqual(acme, {
    address: '100.80.1.20',
    hostname: 'home-remote.example.test',
    port: 38740,
    interfaceName: 'Tailscale',
    peers: ['100.80.1.21'],
    tlsSource: 'acme',
    cloudOrigin: 'https://home.example.test',
  });
  assert.equal(policy(acme).origin, 'https://home-remote.example.test:38740');
  // ACME mode does not depend on Tailscale's HTTPS certificates or MagicDNS name.
  assert.equal(
    planTailnet({
      status: readTailscaleStatus({ ...tailscaleOutput, CertDomains: [] }),
      requested: ['pixel'],
      interfaces: tailscaleAdapters,
      remote,
    }).hostname,
    'home-remote.example.test',
  );
  assert.throws(
    () => planTailnet({ status, requested: ['pixel'], interfaces: tailscaleAdapters }),
    /no "remote" gateway/,
  );
  assert.throws(
    () => planTailnet({ status, requested: ['pixel'], interfaces: tailscaleAdapters, remote, port: 38739 }),
    /fixed by gateways\.remote/,
  );
  assert.equal(
    remoteGateway({
      cloudOrigin: 'https://home.example.test',
      gateways: { local: 'https://home-lan.example.test:38739' },
    }),
    undefined,
  );
  assert.throws(() => resolvePeers(status, []), /at least one/);
  assert.throws(() => resolvePeers(status, ['laptop']), /More than one/);
  assert.throws(() => resolvePeers(status, ['phone']), /No device/);
  assert.throws(() => resolvePeers(status, ['100.80.1.0/24']), /No device/);
  assert.throws(() => resolvePeers(status, ['hub']), /No device/);
  const unsafe = { ...tailscaleOutput };
  for (const [edit, message] of [
    [{ BackendState: 'NeedsLogin' }, /not running/],
    [{ CertDomains: [] }, /HTTPS certificates/],
    [{ Self: { ...tailscaleOutput.Self, DNSName: 'hub.ts.net.' } }, /MagicDNS name/],
    [{ Self: { ...tailscaleOutput.Self, TailscaleIPs: ['fd7a:115c:a1e0::1'] } }, /IPv4/],
  ])
    assert.throws(
      () =>
        planTailnet({
          status: readTailscaleStatus({ ...unsafe, ...edit }),
          requested: ['pixel'],
          interfaces: tailscaleAdapters,
          tls: 'tailscale',
        }),
      message,
    );
  assert.throws(
    () => planTailnet({ status, requested: ['pixel'], interfaces: { Ethernet: tailscaleAdapters.Ethernet }, remote }),
    /no single adapter/,
  );
  assert.throws(
    () =>
      planTailnet({
        status,
        requested: ['pixel'],
        interfaces: { A: tailscaleAdapters.Tailscale, B: tailscaleAdapters.Tailscale },
        remote,
      }),
    /no single adapter/,
  );
  assert.throws(() => readTailscaleStatus({ Self: {} }), /Unexpected output/);
  const script = firewallScript(plan);
  assert.match(
    script,
    /-InterfaceAlias 'Tailscale' -LocalAddress '100\.80\.1\.20' -LocalPort 38739 -RemoteAddress '100\.80\.1\.21','100\.80\.1\.22'/,
  );
  assert.match(script, /-EdgeTraversalPolicy Block/);
  assert.throws(() => firewallScript({ ...plan, peers: ["100.80.1.21'; calc; '"] }), /Unsafe/);
  assert.equal(firewallScript({ ...plan, interfaceName: "Tail'scale" }).includes("'Tail''scale'"), true);
});

test('Tailnet check reports what blocks remote use and never claims a relay or an expiring key is fine', async () => {
  const { readTailscaleStatus, tailnetFindings } = await import('../scripts/tailnet-setup.mts');
  const now = Date.parse('2026-12-17T00:00:00Z');
  const gateway = gatewaySettings({
    ...tailnetConfig,
    address: '100.80.1.20',
    hostname: 'hub.tail1234.ts.net',
    subnets: ['100.80.1.21/32', '100.80.1.22/32', '100.80.1.24/32', '100.80.1.99/32'],
  });
  const codes = findings => findings.map(item => item.level + ':' + item.code);
  const status = readTailscaleStatus({
    ...tailscaleOutput,
    Self: { ...tailscaleOutput.Self, KeyExpiry: '2027-02-01T00:00:00Z' },
  });
  const found = tailnetFindings({
    status,
    interfaces: tailscaleAdapters,
    gateway,
    firewall: 'missing',
    certificateExpiresAt: '2027-01-01T00:00:00Z',
    now,
  });
  assert.deepEqual(
    codes(found).filter(code => !code.startsWith('info:')),
    [
      'ok:running',
      'ok:interface',
      'ok:https',
      'warn:key-expiry',
      'ok:gateway',
      'ok:peer',
      'warn:peer-relay',
      'warn:peer-missing',
      'warn:certificate',
      'warn:firewall',
    ],
  );
  // A relay region on an idle peer is not evidence of a relayed path.
  assert.ok(codes(found).includes('info:peer-idle'));
  assert.ok(!found.some(item => item.code === 'peer-relay' && /tablet/.test(item.message)));
  const broken = readTailscaleStatus({ ...tailscaleOutput, BackendState: 'Stopped', CertDomains: [] });
  assert.ok(
    codes(tailnetFindings({ status: broken, interfaces: {}, gateway: null, now })).includes('fail:not-running'),
  );
  assert.ok(codes(tailnetFindings({ status: broken, interfaces: {}, gateway: null, now })).includes('fail:no-https'));
  const expired = readTailscaleStatus({
    ...tailscaleOutput,
    Self: { ...tailscaleOutput.Self, KeyExpiry: '2026-12-01T00:00:00Z' },
  });
  assert.ok(
    codes(tailnetFindings({ status: expired, interfaces: tailscaleAdapters, gateway: null, now })).includes(
      'fail:key-expiry',
    ),
  );
  const moved = tailnetFindings({
    status: readTailscaleStatus(tailscaleOutput),
    interfaces: tailscaleAdapters,
    gateway: gatewaySettings({ ...tailnetConfig, address: '100.80.1.30' }),
    now,
  });
  assert.ok(codes(moved).includes('fail:gateway-mismatch'));
  assert.ok(
    codes(
      tailnetFindings({ status: readTailscaleStatus(tailscaleOutput), interfaces: tailscaleAdapters, gateway, now }),
    ).includes('fail:certificate'),
  );
});

test(
  'Tailnet publishes one validated certificate pair and keeps it on a failed renewal',
  { timeout: 30000 },
  async t => {
    const folder = await testWorkspace(t, 'tailnet-certificate');
    const hostname = tailnetConfig.hostname;
    const [initial, renewed] = await Promise.all([
      issueTestCertificateChain(join(folder, 'initial'), hostname),
      issueTestCertificateChain(join(folder, 'renewed'), hostname),
    ]);
    const anchors = [new X509Certificate(initial.root), new X509Certificate(renewed.root)];
    const publish = (pair, keyPath = pair.keyPath) =>
      publishTailnetCertificate(folder, hostname, pair.certificatePath, keyPath, anchors);
    const { path, expiresAt } = await publish(initial);
    assert.equal(path, join(folder, 'tailnet-tls-' + hostname + '.json'));
    assert.equal(expiresAt, new X509Certificate(initial.intermediate).validToDate.toISOString());
    const first = await fs.readFile(path);
    await assert.rejects(publish(renewed, initial.keyPath), /key values mismatch/i);
    await assert.rejects(
      publishTailnetCertificate(folder, hostname, renewed.certificatePath, renewed.keyPath),
      /public root/,
    );
    const script = new URL('../scripts/configure-tailnet.mts', import.meta.url);
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        [fileURLToPath(script), '--publish-certificate', hostname, renewed.certificatePath, renewed.keyPath],
        {
          env: { ...process.env, HOMEHUB_DATA: folder },
          windowsHide: true,
        },
      ),
      error =>
        error.code === 1 &&
        /public root/.test(error.stderr) &&
        !/BEGIN .*PRIVATE KEY/.test(error.stderr) &&
        !error.stdout,
    );
    await assert.rejects(
      publishTailnetCertificate(
        folder,
        'new.example-tailnet.ts.net',
        renewed.certificatePath,
        renewed.keyPath,
        anchors,
      ),
      /does not cover/,
    );
    await assert.rejects(
      publishTailnetCertificate(folder, '../' + hostname, renewed.certificatePath, renewed.keyPath, anchors),
      /Invalid Tailnet certificate hostname/,
    );
    assert.ok(first.equals(await fs.readFile(path)));
    assert.equal((await publish(renewed)).path, path);
    const { certificate, privateKey } = JSON.parse(await fs.readFile(path, 'utf8'));
    assert.ok(Buffer.from(certificate).equals(renewed.chain));
    assert.ok(Buffer.from(privateKey).equals(await fs.readFile(renewed.keyPath)));
    assert.equal((await fs.readdir(folder)).filter(name => name.startsWith('tailnet-tls-')).length, 1);
    if (process.platform !== 'win32') assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
    await assert.rejects(gatewayTls(folder, hostname, 'tailscale'), /public root/);
    const legacyCert = join(folder, 'tailnet-cert.pem');
    const legacyKey = join(folder, 'tailnet-key.pem');
    await fs.writeFile(legacyCert, initial.leaf);
    await fs.copyFile(initial.keyPath, legacyKey);
    await fs.writeFile(path, '{"certificate":"private contents');
    await assert.rejects(gatewayTls(folder, hostname, 'tailscale'), {
      message: 'Invalid published Tailnet certificate',
    });
    await fs.unlink(path);
    await assert.rejects(gatewayTls(folder, hostname, 'tailscale'), /Incomplete managed ACME certificate chain/);
  },
);

test('Gateway expires the previous TLS context during a renewal backoff', async () => {
  let fail = false;
  let closed = 0;
  const now = Date.now();
  const config = { address: '192.168.1.20', origin: 'https://hub.example.test:38739', subnets: ['192.168.1.0/24'] };
  const host = gatewayHost(
    enabled => {
      enabled(true);
      return config;
    },
    () => {
      if (fail) throw new Error('renewal unavailable');
      return { options: {}, expiresAt: new Date(now + 31500).toISOString() };
    },
    () =>
      Object.assign(new EventEmitter(), {
        listening: true,
        setSecureContext() {},
        close() {
          this.listening = false;
          closed++;
        },
        closeAllConnections() {},
      }),
    () => {},
    () => {},
  );
  await host.tick(now);
  fail = true;
  await host.tick(now + 31000);
  assert.equal(host.status().listening, true);
  await host.tick(now + 32000); // Before the scheduled retry, but beyond expiry.
  assert.equal(host.status().listening, false);
  assert.equal(host.status().certificateExpiresAt, null);
  assert.equal(closed, 1);
  host.shutdown();
});

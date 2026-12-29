import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayAccess, gatewaySettings, sessionCookie } from '../platform/gateway-access.mts';
import { cloudOrigins, cloudFramePolicy, isCameraCard } from '../platform/cloud-origin.mts';
import { withoutManifest } from '../platform/gateway-proxy.mts';
import { listenGateway } from '../platform/gateway.mts';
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

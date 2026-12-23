import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayAccess, gatewaySettings } from '../platform/gateway-access.mjs';
import { loadFailureReason } from '../platform/gateway-host.mjs';
import {
  gatewayConfiguration,
  gatewayListeners,
  legacyListenerId,
  readGatewayConfiguration,
} from '../platform/gateway-listeners.mts';
import { gatewayBinding, gatewayFailure, gatewayPath, verifyGatewayInterface } from '../platform/gateway-network.mts';
import { listenGateway } from '../platform/gateway.mts';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

const cloudOrigin = 'https://home.example.test';
const localConfig = {
  enabled: true,
  scope: 'this-pc',
  address: '127.0.0.1',
  hostname: 'home-lan.example.test',
  port: 38739,
  subnets: ['127.0.0.1/32'],
  tlsSource: 'acme',
  cloudOrigin,
};
const remoteConfig = {
  enabled: true,
  scope: 'tailnet',
  address: '100.80.1.20',
  hostname: 'home-remote.example.test',
  port: 38739,
  interfaceName: 'Tailscale',
  tlsSource: 'acme',
  subnets: ['100.80.1.21/32'],
  cloudOrigin,
};
const tailscaleConfig = {
  enabled: true,
  scope: 'tailnet',
  address: '100.80.1.20',
  hostname: 'hub.example-tailnet.ts.net',
  port: 38739,
  interfaceName: 'Tailscale',
  tlsSource: 'tailscale',
  subnets: ['100.80.1.21/32'],
};
const tailscaleAdapter = { Tailscale: [{ address: '100.80.1.20', family: 'IPv4', internal: false }] };

test('A remote listener may take a sibling name of the site with its ACME certificate, or the Tailscale name unframed, never a mix', () => {
  const remote = gatewaySettings(remoteConfig, [], 'remote');
  assert.equal(remote.id, 'remote');
  assert.equal(remote.origin, 'https://home-remote.example.test:38739');
  assert.equal(remote.cloudOrigin, cloudOrigin);
  assert.equal(remote.tlsSource, 'acme');
  assert.equal(gatewayPath(remote.scope), 'remote');
  assert.equal(gatewayPath(gatewaySettings(localConfig).scope), 'local');
  assert.equal(gatewaySettings(tailscaleConfig, [], 'remote').cloudOrigin, undefined);
  for (const edit of [
    { hostname: 'hub.example-tailnet.ts.net' }, // A Tailscale name cannot carry a public ACME certificate for the site.
    { cloudOrigin: undefined }, // The ACME form exists to be framed by the site.
    { cloudOrigin: 'https://other.example.org' }, // Only a sibling of the listener's name.
    { tlsSource: undefined },
    { tlsSource: 'tailscale' },
    { subnets: ['100.64.0.0/10'] },
    { address: '192.168.1.20' },
    { interfaceName: undefined },
  ])
    assert.throws(() => gatewaySettings({ ...remoteConfig, ...edit }, [], 'remote'), Error, JSON.stringify(edit));
  assert.throws(() => gatewaySettings({ ...tailscaleConfig, cloudOrigin }, [], 'remote'), /tailnet gateway policy/);
  assert.throws(
    () => gatewaySettings({ ...tailscaleConfig, hostname: 'home-remote.example.test' }, [], 'remote'),
    /tailnet gateway policy/,
  );
  assert.throws(() => gatewaySettings(localConfig, [], 'Local'), /listener name/);
  assert.throws(() => gatewaySettings(localConfig, [], 'a-very-long-listener-name'), /listener name/);
});

test('gateways.json names up to four listeners, keeps one bad listener from the others, and refuses ambiguous pairs', async t => {
  const both = gatewayConfiguration({
    gateways: { format: 2, listeners: { local: localConfig, remote: remoteConfig } },
    legacyPresent: true,
  });
  assert.equal(both.source, 'gateways.json');
  assert.equal(both.legacyConfigIgnored, true);
  assert.deepEqual([...both.listeners.keys()], ['local', 'remote']);
  assert.ok([...both.listeners.values()].every(entry => entry.settings && !entry.error && entry.requested));
  assert.equal(both.listeners.get('remote').settings.id, 'remote');
  // One listener that does not parse does not hold back the other one.
  const broken = gatewayConfiguration({
    gateways: { format: 2, listeners: { local: localConfig, remote: { ...remoteConfig, subnets: ['100.64.0.0/10'] } } },
  });
  assert.ok(broken.listeners.get('local').settings);
  assert.equal(broken.listeners.get('remote').settings, null);
  assert.equal(broken.listeners.get('remote').error.reason, 'configInvalid');
  const disabled = gatewayConfiguration({
    gateways: { format: 2, listeners: { local: { enabled: false }, remote: remoteConfig } },
  });
  assert.equal(disabled.listeners.get('local').requested, false);
  assert.equal(disabled.listeners.get('local').settings, null);
  // Same socket, same name (one cookie host), or two different framing sites: every listener involved refuses.
  for (const edit of [{ address: '127.0.0.1', scope: 'this-pc' }, { hostname: localConfig.hostname }]) {
    const second = { ...localConfig, ...edit, scope: 'this-pc', subnets: ['127.0.0.1/32'], interfaceName: undefined };
    delete second.interfaceName;
    const conflict = gatewayConfiguration({
      gateways: {
        format: 2,
        listeners: { local: localConfig, other: edit.hostname ? { ...localConfig, port: 38740 } : second },
      },
    });
    assert.deepEqual(
      [...conflict.listeners.values()].map(entry => [entry.settings, entry.error?.reason]),
      [
        [null, 'conflict'],
        [null, 'conflict'],
      ],
    );
  }
  const sites = gatewayConfiguration({
    gateways: {
      format: 2,
      listeners: {
        local: localConfig,
        remote: { ...remoteConfig, hostname: 'home-remote.example.org', cloudOrigin: 'https://home.example.org' },
      },
    },
  });
  assert.equal(sites.listeners.get('local').error.reason, 'conflict');
  for (const file of [
    { format: 1, listeners: {} },
    { format: 2 },
    { format: 2, listeners: [] },
    { format: 2, listeners: {}, extra: 1 },
    { format: 2, listeners: { Local: localConfig } },
    { format: 2, listeners: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(id => [id, { enabled: false }])) },
  ]) {
    assert.throws(
      () => gatewayConfiguration({ gateways: file }),
      error => error.reason === 'configInvalid',
      JSON.stringify(file),
    );
  }
  // Without gateways.json, lan.json is the one legacy listener, named by its scope.
  assert.equal(legacyListenerId(tailscaleConfig), 'remote');
  assert.equal(legacyListenerId(localConfig), 'local');
  assert.deepEqual([...gatewayConfiguration({ lan: tailscaleConfig }).listeners.keys()], ['remote']);
  assert.equal(gatewayConfiguration({ lan: localConfig }).source, 'lan.json');
  assert.equal(gatewayConfiguration({}).source, null);
  const folder = await testWorkspace(t, 'gateway-files');
  assert.equal((await readGatewayConfiguration(folder)).source, null);
  await fs.writeFile(join(folder, 'lan.json'), JSON.stringify(tailscaleConfig));
  const legacy = await readGatewayConfiguration(folder);
  assert.deepEqual(
    [legacy.source, legacy.legacyConfigIgnored, [...legacy.listeners.keys()]],
    ['lan.json', false, ['remote']],
  );
  await fs.writeFile(join(folder, 'gateways.json'), JSON.stringify({ format: 2, listeners: { local: localConfig } }));
  const current = await readGatewayConfiguration(folder);
  assert.deepEqual(
    [current.source, current.legacyConfigIgnored, [...current.listeners.keys()]],
    ['gateways.json', true, ['local']],
  );
  await fs.writeFile(join(folder, 'gateways.json'), '{"format":2,');
  await assert.rejects(readGatewayConfiguration(folder));
});

function fakeServer() {
  return Object.assign(new EventEmitter(), {
    listening: true,
    contexts: 0,
    setSecureContext() {
      this.contexts++;
    },
    close() {
      this.listening = false;
    },
    closeAllConnections() {},
  });
}

test('Each listener has its own lifecycle: a failing remote listener never holds back the local one', async () => {
  const now = Date.parse('2026-12-18T08:00:00Z');
  let file = { format: 2, listeners: { local: localConfig, remote: remoteConfig } };
  let interfaces = {};
  const listens = [],
    revoked = [],
    restricted = [],
    events = [];
  const servers = new Map();
  const manager = gatewayListeners({
    load: async () => gatewayConfiguration({ gateways: file }),
    verify: settings => verifyGatewayInterface(settings, interfaces),
    loadTls: async () => ({ options: {}, expiresAt: new Date(now + 90 * 86400000).toISOString() }),
    listen: async settings => {
      listens.push(settings.id);
      const server = fakeServer();
      servers.set(settings.id, { server, settings });
      return server;
    },
    revoke: settings => revoked.push(settings.id),
    restrict: settings => restricted.push([settings.id, [...settings.subnets]]),
    report: (id, event) => events.push(id + ':' + event),
  });
  await manager.tick(now);
  let status = manager.status();
  const byId = () => Object.fromEntries(manager.status().listeners.map(listener => [listener.id, listener]));
  assert.deepEqual(
    status.listeners.map(listener => [listener.id, listener.path, listener.listening, listener.reason]),
    [
      ['local', 'local', true, null],
      ['remote', 'remote', false, 'interfaceUnavailable'],
    ],
  );
  assert.equal(byId().remote.error, 'lanStartupFailed');
  // The top-level fields stay those of the local listener, for scripts that read one listener.
  assert.deepEqual(
    [status.listening, status.error, status.origin, status.configuration, status.configError],
    [true, null, 'https://home-lan.example.test:38739', 'gateways.json', null],
  );
  assert.deepEqual(events.sort(), ['local:ready', 'remote:lanStartupFailed']);
  interfaces = tailscaleAdapter;
  await manager.tick(now + 35000);
  assert.deepEqual(
    manager.status().listeners.map(listener => listener.listening),
    [true, true],
  );
  assert.deepEqual(listens, ['local', 'remote']);
  // The open listener reads its peers live; a new device keeps everyone signed in, a removed one ends its sessions.
  assert.equal(servers.get('remote').settings.accepts('100.80.1.22'), false);
  file = {
    format: 2,
    listeners: { local: localConfig, remote: { ...remoteConfig, subnets: ['100.80.1.21/32', '100.80.1.22/32'] } },
  };
  await manager.tick(now + 70000);
  assert.equal(servers.get('remote').settings.accepts('100.80.1.22'), true);
  assert.deepEqual(restricted, [['remote', ['100.80.1.21/32', '100.80.1.22/32']]]);
  assert.deepEqual(revoked, []);
  assert.deepEqual(listens, ['local', 'remote']);
  // A change of the remote boundary (here its certificate source and name) closes only that listener.
  file = {
    format: 2,
    listeners: { local: localConfig, remote: { ...tailscaleConfig, subnets: ['100.80.1.21/32', '100.80.1.22/32'] } },
  };
  await manager.tick(now + 105000);
  assert.deepEqual(revoked, ['remote']);
  assert.equal(servers.get('local').server.listening, true);
  // A listener removed from the file stops; the other one continues.
  file = { format: 2, listeners: { local: localConfig } };
  await manager.tick(now + 140000);
  assert.deepEqual(revoked, ['remote', 'remote']);
  assert.deepEqual(
    manager.status().listeners.map(listener => listener.id),
    ['local'],
  );
  assert.equal(servers.get('local').server.listening, true);
  // An unreadable file closes the listeners at their next reload and says why.
  file = { format: 3 };
  await manager.tick(now + 175000);
  status = manager.status();
  assert.deepEqual(
    [status.listening, status.configError, status.listeners[0].reason],
    [false, 'configInvalid', 'configInvalid'],
  );
  assert.deepEqual(revoked, ['remote', 'remote', 'local']);
  manager.shutdown();
  const missing = gatewayListeners({
    load: async () => {
      throw gatewayFailure('accounts unreadable', 'accountsUnavailable');
    },
    verify() {},
    loadTls: async () => ({}),
    listen: async () => fakeServer(),
    revoke() {},
    restrict() {},
    report() {},
  });
  await missing.tick(now);
  assert.deepEqual(
    [missing.status().error, missing.status().configError, missing.status().listeners],
    ['lanStartupFailed', 'accountsUnavailable', []],
  );
  assert.equal(loadFailureReason(gatewayFailure('x', 'accountsUnavailable')), 'accountsUnavailable');
  assert.equal(loadFailureReason(gatewayFailure('x', 'somethingElse')), 'configInvalid');
  assert.equal(loadFailureReason(new Error('plain')), 'configInvalid');
});

test('Sessions are bound to one listener: restarting one listener or narrowing its devices leaves the other listener alone', async t => {
  const folder = await testWorkspace(t, 'listener-sessions');
  const access = await gatewayAccess(folder);
  t.after(() => access.shutdown());
  const account = await access.update('set', 'family', 'view', 'camera');
  const local = gatewayBinding(gatewaySettings(localConfig, [], 'local'));
  const remote = gatewayBinding(gatewaySettings(remoteConfig, [], 'remote'));
  assert.notEqual(local, remote);
  const localToken = await access.login(account.name, account.accessKey, '127.0.0.1', local, true);
  const remoteToken = await access.login(account.name, account.accessKey, '100.80.1.21', remote, false);
  const req = (token, peer) => ({
    headers: { cookie: '__Host-homehub-lan=' + token },
    socket: { remoteAddress: peer },
  });
  // A cookie of one listener is not a session on the other, even from the same peer.
  assert.equal(access.current(req(localToken, '127.0.0.1'), remote), null);
  assert.equal(access.current(req(remoteToken, '100.80.1.21'), local), null);
  const stream = () => Object.assign(new EventEmitter(), { destroyed: false });
  const closed = [];
  const localSession = access.current(req(localToken, '127.0.0.1'), local);
  const remoteSession = access.current(req(remoteToken, '100.80.1.21'), remote);
  assert.equal(
    access.track(localSession, stream(), () => closed.push('local')),
    true,
  );
  assert.equal(
    access.track(remoteSession, stream(), () => closed.push('remote')),
    true,
  );
  access.shutdown(local);
  assert.deepEqual(closed, ['local']);
  // The remembered local grant survives its listener's restart, but the old handle cannot track new streams.
  assert.equal(
    access.track(localSession, stream(), () => {}),
    false,
  );
  assert.ok(access.current(req(localToken, '127.0.0.1'), local));
  assert.ok(access.current(req(remoteToken, '100.80.1.21'), remote));
  assert.equal(
    access.track(access.current(req(remoteToken, '100.80.1.21'), remote), stream(), () => closed.push('remote again')),
    true,
  );
  // Narrowing the remote devices ends the removed device's session at once; the local one is untouched.
  assert.equal(await access.restrict(remote, peer => peer === '100.80.1.21'), 0);
  assert.equal(await access.restrict(remote, () => false), 1);
  assert.equal(access.current(req(remoteToken, '100.80.1.21'), remote), null);
  assert.ok(access.current(req(localToken, '127.0.0.1'), local));
  // Stopping the whole gateway closes every listener's streams.
  const fresh = access.current(req(localToken, '127.0.0.1'), local);
  assert.equal(
    access.track(fresh, stream(), () => closed.push('local again')),
    true,
  );
  access.shutdown();
  assert.deepEqual(closed, ['local', 'remote', 'remote again', 'local again']);
  // A removed remembered session does not come back after a restart.
  const narrowed = await access.login(account.name, account.accessKey, '100.80.1.21', remote, true);
  assert.equal(await access.restrict(remote, () => false), 1);
  const reloaded = await gatewayAccess(folder);
  t.after(() => reloaded.shutdown());
  assert.equal(reloaded.current(req(narrowed, '100.80.1.21'), remote), null);
  assert.ok(reloaded.current(req(localToken, '127.0.0.1'), local));
});

test(
  'Two listeners serve at once; each answers the probe for its own path and keeps its streams apart',
  { timeout: 30000 },
  async t => {
    const servers = [];
    let upstream, access;
    const sockets = new Set();
    const folder = await testWorkspace(t, 'listener-pair', () => {
      access?.shutdown();
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      for (const socket of sockets) socket.destroy();
      upstream?.closeAllConnections();
      upstream?.close();
    });
    const ca = await testCertificate(folder);
    access = await gatewayAccess(folder);
    const account = await access.update('set', 'family', 'control', 'camera,climate');
    upstream = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>app</p>'));
    upstream.on('upgrade', (req, socket) => {
      sockets.add(socket);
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
    const home = 'http://127.0.0.1:' + upstream.address().port;
    // Both listeners run on loopback for a portable test; their names, scopes and peer policies are their own.
    const listeners = {};
    for (const [id, scope] of [
      ['local', 'this-pc'],
      ['remote', 'tailnet'],
    ]) {
      const settings = {
        id,
        scope,
        address: '127.0.0.1',
        hostname: 'localhost',
        port: 0,
        origin: '',
        homeOrigin: home,
        cloudOrigin,
        subnets: [],
        interfaceName: scope === 'tailnet' ? 'Tailscale' : undefined,
        accepts: peer => peer === '127.0.0.1',
      };
      const server = await listenGateway(settings, folder, access, { target: () => home, status: () => [] });
      servers.push(server);
      settings.origin = 'https://localhost:' + server.address().port;
      listeners[id] = settings;
    }
    const send = (settings, path, { method = 'GET', headers = {}, body } = {}) =>
      new Promise((resolve, reject) => {
        const req = request(
          settings.origin + path,
          {
            ca,
            family: 4,
            agent: false,
            method,
            headers: {
              ...headers,
              ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
            },
          },
          res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () =>
              resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const login = async settings => {
      const reply = await send(settings, '/session', {
        method: 'POST',
        headers: { Origin: settings.origin, 'Sec-Fetch-Site': 'same-origin', 'X-HomeHub-LAN': 'portal' },
        body: JSON.stringify({ name: account.name, key: account.accessKey }),
      });
      assert.equal(reply.code, 200);
      return reply.headers['set-cookie'][0].split(';')[0];
    };
    for (const [path, settings] of Object.entries(listeners)) {
      const probe = await send(settings, '/homehub-probe', { headers: { Origin: cloudOrigin } });
      assert.equal(probe.code, 200);
      assert.deepEqual(JSON.parse(probe.body), { homehub: 1, path });
      assert.equal(probe.headers['access-control-allow-origin'], cloudOrigin);
      assert.equal(probe.headers['access-control-allow-credentials'], undefined);
      assert.equal(probe.headers['set-cookie'], undefined);
    }
    const localCookie = await login(listeners.local);
    const remoteCookie = await login(listeners.remote);
    const app = (settings, Cookie) =>
      send(settings, '/apps/climate/', { headers: { Cookie, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal((await app(listeners.local, localCookie)).code, 200);
    assert.equal((await app(listeners.remote, remoteCookie)).code, 200);
    const anonymous = (await app(listeners.remote, '')).code;
    assert.notEqual(anonymous, 200);
    assert.equal(
      (await app(listeners.remote, localCookie)).code,
      anonymous,
      'a local cookie is not a session on the remote listener',
    );
    const stream = (settings, Cookie) =>
      new Promise((resolve, reject) => {
        const req = request(settings.origin + '/apps/camera/stream', {
          ca,
          family: 4,
          agent: false,
          headers: {
            Cookie,
            Origin: settings.origin,
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          },
        });
        req.on('upgrade', (_res, socket) => {
          sockets.add(socket);
          resolve(socket);
        });
        req.on('response', res => reject(new Error('No upgrade: ' + res.statusCode)));
        req.on('error', reject);
        req.end();
      });
    const localStream = await stream(listeners.local, localCookie);
    const remoteStream = await stream(listeners.remote, remoteCookie);
    const ended = socket =>
      new Promise(resolve => {
        if (socket.destroyed) resolve();
        else socket.once('close', resolve);
      });
    // The local listener restarts: its streams end, the remote stream continues.
    access.shutdown(gatewayBinding(listeners.local));
    await ended(localStream);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(remoteStream.destroyed, false);
    assert.equal((await app(listeners.remote, remoteCookie)).code, 200);
    // Revoking every listener ends the rest.
    access.shutdown();
    await ended(remoteStream);
  },
);

test(
  'The probe answers only the configured site, only from a permitted device, and discloses nothing else',
  { timeout: 30000 },
  async t => {
    const servers = [];
    let access;
    const folder = await testWorkspace(t, 'listener-probe', () => {
      access?.shutdown();
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
    });
    const ca = await testCertificate(folder);
    access = await gatewayAccess(folder);
    const open = async (overrides = {}) => {
      const settings = {
        id: 'local',
        scope: 'this-pc',
        address: '127.0.0.1',
        hostname: 'localhost',
        port: 0,
        origin: '',
        homeOrigin: 'http://127.0.0.1:9',
        cloudOrigin,
        subnets: [],
        accepts: peer => peer === '127.0.0.1',
        ...overrides,
      };
      const server = await listenGateway(settings, folder, access, { target: () => null, status: () => [] });
      servers.push(server);
      settings.origin = 'https://localhost:' + server.address().port;
      return settings;
    };
    const send = (settings, { method = 'GET', headers = {}, body, host } = {}) =>
      new Promise((resolve, reject) => {
        const url = new URL(settings.origin + '/homehub-probe');
        const req = request(
          {
            host: '127.0.0.1',
            port: url.port,
            path: url.pathname,
            servername: 'localhost',
            ca,
            agent: false,
            method,
            headers: { Host: host ?? url.host, ...headers, ...(body && { 'Content-Length': Buffer.byteLength(body) }) },
          },
          res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () =>
              resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const settings = await open();
    const ok = await send(settings, { headers: { Origin: cloudOrigin } });
    assert.deepEqual(
      [ok.code, ok.body, ok.headers['access-control-allow-origin'], ok.headers.vary],
      [200, '{"homehub":1,"path":"local"}', cloudOrigin, 'Origin'],
    );
    const preflight = await send(settings, {
      method: 'OPTIONS',
      headers: {
        Origin: cloudOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.deepEqual(
      [
        preflight.code,
        preflight.headers['access-control-allow-origin'],
        preflight.headers['access-control-allow-methods'],
        preflight.headers['access-control-allow-private-network'],
        preflight.body,
      ],
      [204, cloudOrigin, 'GET', 'true', ''],
    );
    const plain = await send(settings, {
      method: 'OPTIONS',
      headers: { Origin: cloudOrigin, 'Access-Control-Request-Method': 'GET' },
    });
    assert.deepEqual([plain.code, plain.headers['access-control-allow-private-network']], [204, undefined]);
    // A session cookie changes nothing in the answer.
    const member = await access.update('set', 'family', 'view', 'camera');
    const token = await access.login(member.name, member.accessKey, '127.0.0.1', gatewayBinding(settings), false);
    const signed = await send(settings, { headers: { Origin: cloudOrigin, Cookie: '__Host-homehub-lan=' + token } });
    assert.deepEqual([signed.code, signed.body, signed.headers['set-cookie']], [200, ok.body, undefined]);
    for (const [name, options] of [
      ['no Origin', {}],
      ['another site', { headers: { Origin: 'https://evil.example.test' } }],
      ['the gateway itself', { headers: { Origin: settings.origin } }],
      ['a write', { method: 'POST', headers: { Origin: cloudOrigin }, body: '{}' }],
      ['a body on GET', { headers: { Origin: cloudOrigin }, body: 'x' }],
      ['another Host', { headers: { Origin: cloudOrigin }, host: 'evil.example.test' }],
      [
        'a preflight for headers',
        {
          method: 'OPTIONS',
          headers: {
            Origin: cloudOrigin,
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'x-test',
          },
        },
      ],
      [
        'a preflight for a write',
        { method: 'OPTIONS', headers: { Origin: cloudOrigin, 'Access-Control-Request-Method': 'POST' } },
      ],
    ]) {
      const refused = await send(settings, options);
      assert.equal(refused.code, 403, name);
      assert.equal(refused.headers['access-control-allow-origin'], undefined, name);
    }
    const unframed = await open({ cloudOrigin: undefined });
    assert.equal((await send(unframed, { headers: { Origin: cloudOrigin } })).code, 403);
    const elsewhere = await open({ accepts: () => false });
    assert.equal((await send(elsewhere, { headers: { Origin: cloudOrigin } })).code, 403);
    const remote = await open({ id: 'remote', scope: 'tailnet', interfaceName: 'Tailscale' });
    assert.equal((await send(remote, { headers: { Origin: cloudOrigin } })).body, '{"homehub":1,"path":"remote"}');
  },
);

test('The first gateways.json is proposed from lan.json and the kept backups, and is written only after every listener passes', async t => {
  const { planGatewayMigration, applyGatewayMigration, currentListeners, saveGatewayListener } =
    await import('../scripts/gateway-config.mjs');
  const folder = await testWorkspace(t, 'gateway-migration');
  const local = {
    enabled: true,
    scope: 'this-pc',
    address: '127.0.0.1',
    hostname: 'lan.example.test',
    port: 38739,
    subnets: ['127.0.0.1/32'],
    cloudOrigin: 'https://home.example.test',
  };
  // The history a single listener left: Tailscale replaced lan.json and the tools kept the local listener as a backup.
  await fs.writeFile(join(folder, 'lan.json'), JSON.stringify(tailscaleConfig));
  const older = join(folder, 'lan-before-cloud-00000000-0000-4000-8000-000000000001.json');
  const newer = join(folder, 'lan-before-tailnet-00000000-0000-4000-8000-000000000002.json');
  await fs.writeFile(older, JSON.stringify({ ...local, port: 38740 }));
  await fs.writeFile(newer, JSON.stringify(local));
  await fs.utimes(older, new Date('2026-01-01'), new Date('2026-01-01'));
  await fs.writeFile(join(folder, 'lan-before-tailnet-not-a-uuid.json'), JSON.stringify({ ...local, port: 38741 }));
  assert.deepEqual(await currentListeners(folder), { source: 'lan.json', listeners: { remote: tailscaleConfig } });
  const remote = { hostname: 'home-remote.example.test', port: 38739, cloudOrigin: 'https://home.example.test' };
  const plan = await planGatewayMigration({ directory: folder, remote });
  assert.deepEqual(plan.listeners, { local, remote: tailscaleConfig });
  assert.match(plan.notes.join('\n'), /local: this-pc listener from lan-before-tailnet-00000000/);
  // Without a valid certificate for the site's sibling name the remote listener keeps its Tailscale name.
  assert.match(plan.notes.join('\n'), /No valid certificate for home-remote\.example\.test.*-Gateway remote/);
  // Every listener passes its own preflight before anything is written.
  await assert.rejects(applyGatewayMigration({ directory: folder, listeners: { local } }), /ENOENT|certificate/i);
  assert.equal((await fs.readdir(folder)).includes('gateways.json'), false);
  await testCertificate(folder, 'DNS:lan.example.test');
  const written = await applyGatewayMigration({ directory: folder, listeners: { local } });
  assert.deepEqual(JSON.parse(await fs.readFile(written.path, 'utf8')), { format: 2, listeners: { local } });
  assert.deepEqual(
    JSON.parse(await fs.readFile(join(folder, 'lan.json'), 'utf8')),
    tailscaleConfig,
    'lan.json stays for a rollback',
  );
  await assert.rejects(planGatewayMigration({ directory: folder, remote }), /already exists/);
  await assert.rejects(applyGatewayMigration({ directory: folder, listeners: { local } }), /appeared/);
  // A listener that conflicts with the others is refused before the file changes.
  const before = await fs.readFile(written.path, 'utf8');
  await assert.rejects(
    saveGatewayListener({ directory: folder, id: 'second', value: { ...local, port: 38742 }, interfaces: {} }),
    /would not be valid.*conflict/,
  );
  assert.equal(await fs.readFile(written.path, 'utf8'), before);
  const empty = await testWorkspace(t, 'gateway-migration-empty');
  await assert.rejects(planGatewayMigration({ directory: empty, remote }), /No usable lan\.json/);
});

test('Tailnet check names the DNS record, the ACME certificate and both listeners in the site mode', async () => {
  const { readTailscaleStatus, tailnetFindings } = await import('../scripts/tailnet-setup.mjs');
  const now = Date.parse('2026-12-18T00:00:00Z');
  const status = readTailscaleStatus({
    BackendState: 'Running',
    CertDomains: [],
    CurrentTailnet: { MagicDNSEnabled: true },
    Self: { HostName: 'hub', DNSName: 'hub.tail1234.ts.net.', TailscaleIPs: ['100.80.1.20'], Online: true },
    Peer: {
      a: {
        HostName: 'Pixel',
        DNSName: 'pixel.tail1234.ts.net.',
        TailscaleIPs: ['100.80.1.21'],
        Online: true,
        CurAddr: '203.0.113.5:41641',
      },
    },
  });
  const gateway = gatewaySettings(remoteConfig, [], 'remote');
  const local = gatewaySettings(localConfig, [], 'local');
  const remote = { hostname: 'home-remote.example.test', port: 38739, cloudOrigin };
  const codes = findings => findings.map(item => item.level + ':' + item.code);
  const healthy = tailnetFindings({
    status,
    interfaces: tailscaleAdapter,
    gateway,
    local,
    firewall: 'present',
    remote,
    now,
    certificateExpiresAt: '2027-02-01T00:00:00Z',
    dns: { system: ['100.80.1.20'], public: ['100.80.1.20'] },
    reachable: { local: true, remote: true },
  });
  assert.deepEqual(
    codes(healthy).filter(code => !code.startsWith('info:')),
    [
      'ok:running',
      'ok:interface',
      'ok:key-expiry',
      'ok:gateway',
      'ok:peer',
      'ok:dns-remote',
      'ok:acme-remote',
      'ok:local-listener',
      'ok:remote-listener',
      'ok:firewall',
    ],
  );
  assert.ok(
    !codes(healthy).some(code => code.endsWith(':https')),
    'the site mode does not need Tailscale certificates',
  );
  const broken = tailnetFindings({
    status,
    interfaces: tailscaleAdapter,
    gateway,
    local,
    remote,
    now,
    certificateExpiresAt: '2026-12-28T00:00:00Z',
    dns: { system: null, public: ['100.80.1.20'] },
    reachable: { local: false, remote: false },
  });
  assert.deepEqual(
    codes(broken).filter(code => /dns|acme|listener/.test(code)),
    ['fail:dns-remote', 'warn:acme-remote', 'warn:local-listener', 'fail:remote-listener'],
  );
  assert.match(broken.find(item => item.code === 'dns-remote').message, /1\.1\.1\.1.*Override local DNS/);
  const wrong = tailnetFindings({
    status,
    interfaces: tailscaleAdapter,
    gateway,
    remote,
    now,
    dns: { system: ['100.80.1.99'], public: ['100.80.1.99'] },
  });
  assert.match(wrong.find(item => item.code === 'dns-remote').message, /A record/);
  assert.ok(codes(wrong).includes('fail:acme-remote'));
  assert.ok(codes(wrong).includes('info:local-listener'));
  const renamed = tailnetFindings({
    status,
    interfaces: tailscaleAdapter,
    gateway,
    remote: { ...remote, hostname: 'home2.example.test' },
    now,
  });
  assert.ok(codes(renamed).includes('fail:gateway-mismatch'));
});

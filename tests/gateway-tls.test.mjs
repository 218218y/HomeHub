// The certificates of a listener: loading, renewal and what stays closed without them.
import assert from 'node:assert/strict';
import { gatewaySettings } from '../platform/gateway-network.mts';
import { X509Certificate } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:tls';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayAccess, gatewayTls, acmePemDirectory, validateAcmeChain } from '../platform/gateway-access.mts';
import { gatewayHost } from '../platform/gateway-host.mts';
import { listenGateway } from '../platform/gateway.mts';
import { issueTestCertificateChain, testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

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

// Access through Tailscale: who may connect, and the setup and check tools.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request } from 'node:https';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { gatewayAccess, gatewaySettings, gatewayTls, publishTailnetCertificate } from '../platform/gateway-access.mts';
import { gatewayHost } from '../platform/gateway-host.mts';
import { listenGateway } from '../platform/gateway.mts';
import { gatewayBinding } from '../platform/gateway-network.mts';
import { issueTestCertificateChain, testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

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

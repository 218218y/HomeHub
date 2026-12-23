import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ControlPlane, projectOrigin } from '../../platform/cluster/control-plane.mts';
import { nodeIdentity } from '../../platform/cluster/identity.mts';
import { NodeAuth } from '../../platform/cluster/node-auth.mts';
import { projectRequest } from '../../platform/cluster/project-transport.mts';
import { testCertificate } from '../tls-fixture.mjs';

const home = randomUUID();
const nodeId = randomUUID();
const proof = { nodeId, publicKey: '01'.repeat(32), code: randomUUID() };
const jwt = claims => `dummy.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const accessToken = jwt({ role: 'authenticated', sub: randomUUID() });
const publishableKey = 'sb_publishable_fixture';

test('the agent sends only a client key and a user JWT to canonical Supabase or local origins', () => {
  const origin = 'https://abcdefghijklmnopqrst.supabase.co';
  assert.equal(projectOrigin(origin), origin);
  const lan = 'https://coordinator.home.arpa';
  assert.equal(projectOrigin(lan), lan);
  for (const bad of [
    origin + '/',
    origin + '?x',
    origin + '.example.org',
    origin + '@example.org',
    origin.replace('https:', 'http:'),
    'http://127.0.0.2:54321',
    'http://127.0.0.1:54321/rest/v1',
    'https://user@abcdefghijklmnopqrst.supabase.co',
    'http://2130706433:54321',
    lan + ':443',
    lan + '/',
    lan + '.example.org',
    'http://coordinator.home.arpa',
    'https://-coordinator.home.arpa',
    'https://another.coordinator.home.arpa',
    'https://user@coordinator.home.arpa',
  ]) {
    assert.throws(() => projectOrigin(bad), /project URL/);
  }
  const secretKey = 'sb_secret_fixture';
  assert.throws(() => new ControlPlane({ origin, home, accessToken, publishableKey: secretKey }), /publishable/);
  const serviceToken = jwt({ role: 'service_role' });
  assert.throws(() => new ControlPlane({ origin, home, accessToken, publishableKey: serviceToken }), /anon key/);
  assert.throws(
    () => new ControlPlane({ origin, home, accessToken: serviceToken, publishableKey }),
    /Auth access token/,
  );
  assert.throws(
    () => new ControlPlane({ origin, home, accessToken: jwt({ role: 'anon' }), publishableKey }),
    /Auth access token/,
  );
});

test('local Auth and RPC verify TLS and never redirect or send credentials to a different authority', async t => {
  const workspace = await fs.mkdtemp(join(tmpdir(), 'homehub-coordinator-'));
  const hostname = 'coordinator.home.arpa';
  const origin = `https://${hostname}`;
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const cert = await testCertificate(workspace, `DNS:${hostname}`);
  const calls = [];
  const lastSeen = '2026-12-07T03:00:00Z';
  const server = https.createServer(
    { key: await fs.readFile(join(workspace, 'lan-key.pem')), cert },
    async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({
        path: req.url,
        key: req.headers.apikey,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks)),
      });
      if (req.url.startsWith('/auth/v1/token?')) {
        res.end(
          JSON.stringify({ access_token: accessToken, refresh_token: 'fixture_refresh_token', expires_in: 3600 }),
        );
      } else if (req.url.endsWith('_contact')) {
        res.end(JSON.stringify({ nodeId, protocol: 1, lastSeen }));
      } else {
        res.writeHead(307, { location: 'https://different.home.arpa/' }).end();
      }
    },
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const nativeRequest = https.request;
  let addFixtureTrust = false;
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(options.rejectUnauthorized, true);
    assert.ok(Array.isArray(options.ca));
    return nativeRequest(
      url,
      {
        ...options,
        hostname: '127.0.0.1',
        port: server.address().port,
        servername: url.hostname,
        ...(addFixtureTrust && { ca: cert }),
      },
      callback,
    );
  });

  const api = new ControlPlane({ origin, home, publishableKey, accessToken });
  await assert.rejects(api.contact(nodeId), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  addFixtureTrust = true;
  const mismatch = new ControlPlane({ origin: 'https://different.home.arpa', home, publishableKey, accessToken });
  await assert.rejects(mismatch.contact(nodeId), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.deepEqual(calls, []);

  const account = new NodeAuth(origin, publishableKey);
  assert.equal((await account.signIn('fixture@example.test', 'fixture-password')).accessToken, accessToken);
  assert.deepEqual(await api.contact(nodeId), { nodeId, protocol: 1, lastSeen });
  await assert.rejects(api.approve(proof), /response status/);
  assert.deepEqual(
    calls.map(call => call.path),
    ['/auth/v1/token?grant_type=password', '/rest/v1/rpc/homehub_contact', '/rest/v1/rpc/homehub_approve_node'],
  );
  assert.ok(calls.every(call => call.key === publishableKey));
  assert.equal(calls[1].auth, `Bearer ${accessToken}`);
  assert.equal(calls[1].body.p_home, home);
});

test('pairing has a fixed RPC contract, rejects mismatched responses and never follows redirects', async t => {
  const requests = [];
  let result = { nodeId, protocol: 1, lastSeen: '2026-12-06T12:00:00.000Z' };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) });
    if (request.url.endsWith('_approve_node')) {
      response.writeHead(307, { location: '/must-not-follow' }).end();
    } else if (request.url.endsWith('_contact')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } else {
      response.writeHead(204).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = new ControlPlane({
    origin: `http://127.0.0.1:${server.address().port}`,
    home,
    accessToken,
    publishableKey,
  });
  await api.pair(proof);
  assert.equal(requests[0].path, '/rest/v1/rpc/homehub_request_pairing');
  assert.equal(requests[0].headers.authorization, `Bearer ${accessToken}`);
  assert.deepEqual(requests[0].body, {
    p_home: home,
    p_protocol: 1,
    p_node: nodeId,
    p_key: proof.publicKey,
    p_code: proof.code,
  });
  assert.deepEqual(await api.contact(nodeId), result);
  result = { ...result, nodeId: randomUUID() };
  await assert.rejects(api.contact(nodeId), /contact receipt/);
  await assert.rejects(api.approve(proof));
  assert.equal(requests.length, 4);
});

test(
  'Windows retries an HTTPS issuer failure with system trust before sending a Supabase request',
  {
    skip: process.platform !== 'win32',
  },
  async t => {
    const workspace = await fs.mkdtemp(join(tmpdir(), 'homehub-project-tls-'));
    const hostname = 'abcdefghijklmnopqrst.supabase.co';
    const origin = `https://${hostname}`;
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const cert = await testCertificate(workspace, `DNS:${hostname}`);
    let requests = 0;
    const server = https.createServer({ key: await fs.readFile(join(workspace, 'lan-key.pem')), cert }, (req, res) => {
      requests++;
      assert.equal(req.headers.apikey, publishableKey);
      res.end('{"healthy":true}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    let code = 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY';
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('fetch failed', { cause: { code } });
    });
    const native = https.request;
    t.mock.method(https, 'request', (url, options, callback) => {
      assert.equal(options.rejectUnauthorized, true);
      assert.ok(Array.isArray(options.ca));
      return native(
        url,
        { ...options, hostname: '127.0.0.1', port: server.address().port, servername: hostname, ca: cert },
        callback,
      );
    });
    const request = () =>
      projectRequest(origin, '/auth/v1/health', { method: 'GET', headers: { apikey: publishableKey } });
    assert.deepEqual(await (await request()).json(), { healthy: true });
    assert.equal(requests, 1);
    code = 'ECONNRESET';
    await assert.rejects(request(), /fetch failed/);
    assert.equal(requests, 1);
  },
);

test(
  'Windows persists one DPAPI identity across concurrent starts and binds it to the project and home',
  {
    skip: process.platform !== 'win32',
  },
  async t => {
    const localAppData = await fs.mkdtemp(join(tmpdir(), 'homehub-cluster-lab-'));
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = localAppData;
    t.after(async () => {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
      await fs.rm(localAppData, { recursive: true, force: true });
    });
    const binding = { origin: 'http://127.0.0.1:54321', home };
    await assert.rejects(nodeIdentity('node-a', binding), /not been created/);
    const [first, second] = await Promise.all([
      nodeIdentity('node-a', binding, true),
      nodeIdentity('node-a', binding, true),
    ]);
    assert.deepEqual(first, second);
    assert.deepEqual(await nodeIdentity('node-a', binding), first);
    assert.notEqual((await nodeIdentity('node-b', binding, true)).nodeId, first.nodeId);
    const file = join(localAppData, 'HomeHubClusterLab', 'node-a.dpapi');
    assert.equal((await fs.readFile(file)).includes(Buffer.from(first.nodeId)), false);
    await assert.rejects(nodeIdentity('node-a', { ...binding, home: randomUUID() }, true), /does not match/);
    assert.deepEqual(await nodeIdentity('node-a', binding), first);
  },
);

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { scopes } from '../../platform/cluster/sync-gate.mts';
import { ShadowAgent, shadowConfiguration } from '../../platform/cluster/agent.mts';
import { homeSettings } from '../../platform/home-settings.mts';
import { shadowSnapshot } from '../../platform/cluster/shadow-snapshot.mts';
import { previewWindow } from '../../platform/cluster/schedule-preview.mts';
import { testWorkspace } from '../workspace.mjs';

const home = randomUUID();
const actor = randomUUID();
const device = randomUUID();
const group = randomUUID();
const access =
  'fixture.' + Buffer.from(JSON.stringify({ role: 'authenticated', sub: actor })).toString('base64url') + '.signature';
const known = { catalog: 1, climate: 1, lighting: 0 };
const snapshot = {
  catalog: {
    kind: 'snapshot',
    cursor: 1,
    items: [
      { id: device, revision: 1, value: { adapter: 'climate', vendorRef: '112233445566', name: 'Cooling', room: '' } },
    ],
  },
  climate: {
    kind: 'snapshot',
    adapter: 'climate',
    cursor: 1,
    items: [
      { id: group, kind: 'group', revision: 1, value: { name: 'Every room', actions: { [device]: { power: 0 } } } },
    ],
  },
  lighting: { kind: 'snapshot', adapter: 'lighting', cursor: 0, items: [] },
};

test('a combined shadow snapshot rejects wrong-device references and a regressing or unexplained revision', () => {
  const valid = { state: 'approved', revisions: known, snapshot };
  assert.equal(shadowSnapshot(valid, null).snapshot.devices.length, 1);
  const changed = structuredClone(valid);
  changed.snapshot.catalog.items[0].id = randomUUID();
  assert.throws(() => shadowSnapshot(changed, null), /no catalog device/);
  assert.throws(() => shadowSnapshot(valid, { ...known, lighting: 2 }), /revisions/);
  assert.throws(() => shadowSnapshot({ ...valid, snapshot: null }, null), /Missing changed/);
});

test('an installed schedule preview uses an explicit bounded UTC window', () => {
  const now = previewWindow();
  assert.equal(Date.parse(now.throughUtc) - Date.parse(now.afterUtc), 2 * 86400000);
  assert.deepEqual(previewWindow('2026-12-06T00:00:00Z', '2026-12-07T00:00:00.100Z'), {
    afterUtc: '2026-12-06T00:00:00.000Z',
    throughUtc: '2026-12-07T00:00:00.100Z',
  });
  assert.throws(() => previewWindow('2026-12-06T00:00:00Z'), /timestamps/);
  assert.throws(() => previewWindow('2026-11-31T00:00:00Z', '2026-12-06T00:00:00Z'), /valid UTC/);
  assert.throws(() => previewWindow('2026-12-06T00:00:00Z', '2026-12-15T00:00:00Z'), /eight days/);
});

test('a retained cluster enrollment fails closed when either installation loses its configuration', async t => {
  const root = await testWorkspace(t, 'shadow-enrollment');
  const installed = join(root, 'installed');
  const state = join(root, 'state');
  await Promise.all([fs.mkdir(installed), fs.mkdir(state)]);
  const marker = join(state, 'cluster-shadow.json');
  const installEnrollment = join(installed, 'cluster-enrollment.json');
  const stateEnrollment = join(state, 'cluster-enrollment.json');
  const config = shadowConfiguration('http://127.0.0.1:54321', home, 'sb_publishable_fixture', 'Test Node');
  await fs.writeFile(marker, JSON.stringify(config));
  const upgraded = new ShadowAgent(state, installed);
  await upgraded.load();
  assert.equal(upgraded.status().state, 'signInRequired');
  const guard = JSON.parse(await fs.readFile(stateEnrollment, 'utf8'));
  assert.deepEqual(JSON.parse(await fs.readFile(installEnrollment, 'utf8')), guard);
  await fs.unlink(marker);
  const withoutConfig = new ShadowAgent(state, installed);
  await withoutConfig.load();
  assert.equal(withoutConfig.status().mode, 'shadow');
  assert.equal(withoutConfig.status().state, 'configurationError');
  await fs.writeFile(marker, JSON.stringify({ ...config, home: randomUUID() }));
  const wrongHome = new ShadowAgent(state, installed);
  await wrongHome.load();
  assert.equal(wrongHome.status().state, 'configurationError');
  await fs.unlink(stateEnrollment);
  await fs.writeFile(marker, JSON.stringify(config));
  const recovered = new ShadowAgent(state, installed);
  await recovered.load();
  assert.equal(recovered.status().state, 'signInRequired');
  assert.deepEqual(JSON.parse(await fs.readFile(stateEnrollment, 'utf8')), guard);
});

test('a paused installation sends no cloud request, stays paused across a restart and resumes on demand', async t => {
  const root = await testWorkspace(t, 'shadow-pause');
  const installed = join(root, 'installed');
  const state = join(root, 'state');
  await Promise.all([fs.mkdir(installed), fs.mkdir(state)]);
  const config = shadowConfiguration('http://127.0.0.1:54321', home, 'sb_publishable_fixture', 'Test Node');
  await fs.writeFile(join(state, 'cluster-shadow.json'), JSON.stringify(config));
  const requests = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('A paused installation must not call the cloud');
  });
  const agent = new ShadowAgent(state, installed);
  await agent.load();
  assert.equal(agent.status().paused, undefined);
  await agent.pause();
  assert.equal(agent.status().paused, true);
  await agent.tick(Number.MAX_SAFE_INTEGER);
  assert.equal(requests.mock.calls.length, 0);
  assert.equal(agent.replicaApi(), null);
  assert.equal(agent.dreameHistoryContext(), null);
  const restarted = new ShadowAgent(state, installed);
  await restarted.load();
  assert.equal(restarted.status().paused, true);
  await restarted.tick(Number.MAX_SAFE_INTEGER);
  assert.equal(requests.mock.calls.length, 0);
  await restarted.resume();
  assert.equal(restarted.status().paused, undefined);
  const again = new ShadowAgent(state, installed);
  await again.load();
  assert.equal(again.status().paused, undefined);
});

test(
  'the Windows shadow agent persists only protected refresh state and resumes the approved node after restart',
  {
    skip: process.platform !== 'win32',
    timeout: 90000,
  },
  async t => {
    const root = await testWorkspace(t, 'shadow-agent');
    const installed = join(root, 'installed');
    await fs.mkdir(installed);
    let approved = false;
    let revoked = false;
    let pairing;
    let refreshes = 0;
    const failures = [];
    const server = createServer(async (req, res) => {
      try {
        const parts = [];
        for await (const chunk of req) parts.push(chunk);
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        res.setHeader('content-type', 'application/json');
        if (req.url === '/auth/v1/token?grant_type=password') {
          assert.deepEqual(body, { email: 'node@example.test', password: 'fixture password' });
          res.end(JSON.stringify({ access_token: access, refresh_token: 'refresh_fixture_0', expires_in: 3600 }));
        } else if (req.url === '/auth/v1/token?grant_type=refresh_token') {
          assert.equal(body.refresh_token, `refresh_fixture_${refreshes}`);
          refreshes++;
          res.end(
            JSON.stringify({ access_token: access, refresh_token: `refresh_fixture_${refreshes}`, expires_in: 3600 }),
          );
        } else if (req.url === '/rest/v1/rpc/homehub_request_pairing') {
          pairing = body;
          res.writeHead(204).end();
        } else if (req.url === '/rest/v1/rpc/homehub_shadow_snapshot') {
          assert.equal(body.p_node, pairing.p_node);
          if (revoked) res.writeHead(403).end('{}');
          else
            res.end(
              JSON.stringify(
                approved
                  ? { state: 'approved', revisions: known, snapshot: body.p_known ? null : snapshot }
                  : { state: 'pending' },
              ),
            );
        } else if (req.url === '/rest/v1/rpc/homehub_sync_heads') {
          res.writeHead(503).end('{}'); // heads that do not answer: the agent keeps polling the snapshot
        } else {
          assert.fail('Unexpected shadow endpoint');
        }
      } catch (error) {
        failures.push(error);
        res.writeHead(500).end('{}');
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    let agent = new ShadowAgent(root, installed);
    await agent.load();
    assert.equal(agent.status().mode, 'standalone');
    await agent.configure(shadowConfiguration(origin, home, 'sb_publishable_fixture', 'כחול'));
    const proof = await agent.pair('node@example.test', 'fixture password');
    assert.equal(proof.nodeId, pairing.p_node);
    await agent.tick();
    assert.equal(agent.status().state, 'pending');
    assert.equal(agent.configuration(), null);
    assert.equal(agent.planInput('climate'), null);
    const session = await fs.readFile(join(root, 'cluster', 'session.json'), 'utf8');
    for (const secret of ['fixture password', 'refresh_fixture', access]) assert.ok(!session.includes(secret));
    approved = true;
    await agent.close();
    agent = new ShadowAgent(root, installed);
    await agent.load();
    await agent.tick();
    assert.equal(refreshes, 1);
    assert.equal(agent.status().nodeId, proof.nodeId);
    assert.equal(agent.status().state, 'synced');
    assert.equal(agent.status().writeReady, false);
    assert.deepEqual(agent.configuration(), {
      revisions: known,
      devices: [{ id: device, adapter: 'climate', name: 'Cooling', room: '' }],
      climate: [{ id: group, kind: 'group', name: 'Every room', enabled: null }],
      lighting: [],
    });
    assert.deepEqual(agent.planInput('climate'), {
      catalog: { cursor: 1, items: snapshot.catalog.items },
      definitions: { adapter: 'climate', cursor: 1, items: snapshot.climate.items },
    });
    assert.deepEqual(agent.planInput('lighting'), {
      catalog: { cursor: 1, items: [] },
      definitions: { adapter: 'lighting', cursor: 0, items: [] },
    });
    const cached = JSON.parse(await fs.readFile(join(root, 'cluster', 'shadow-snapshot.json'), 'utf8'));
    assert.deepEqual(cached.revisions, known);
    assert.equal(cached.climate[0].id, group);
    revoked = true;
    await agent.tick(performance.now() + 3500);
    assert.equal(agent.status().state, 'denied');
    assert.equal(agent.configuration(), null);
    assert.equal(agent.planInput('climate'), null);
    await assert.rejects(fs.stat(join(root, 'cluster', 'shadow-snapshot.json')), { code: 'ENOENT' });
    await agent.signOut();
    assert.equal(agent.status().mode, 'shadow');
    await agent.close();
    assert.deepEqual(failures, []);
  },
);

test(
  'a transient catalogue failure leaves the separately authorized Dreame ledger reachable',
  {
    skip: process.platform !== 'win32',
    timeout: 30000,
  },
  async t => {
    const root = await testWorkspace(t, 'replica-ledger-connection');
    const installed = join(root, 'installed');
    await fs.mkdir(installed);
    // This fixture uses the hosted project's address, so its bell must not open a real connection.
    const bells = [];
    const agent = new ShadowAgent(root, installed, async address => {
      bells.push(new URL(address).hostname);
      throw new Error('No network in tests');
    });
    t.after(() => agent.close());
    let status = 504;
    let refreshStatus = 200;
    t.mock.method(globalThis, 'fetch', async (uri, request) => {
      const url = new URL(uri);
      assert.equal(url.origin, homeSettings.cloudProject);
      if (url.pathname === '/auth/v1/token') {
        if (url.searchParams.get('grant_type') === 'refresh_token' && refreshStatus !== 200)
          return Response.json({}, { status: refreshStatus });
        return Response.json({ access_token: access, refresh_token: 'refresh_fixture_0', expires_in: 3600 });
      }
      if (url.pathname.endsWith('/homehub_request_pairing')) return new Response(null, { status: 204 });
      assert.ok(url.pathname.endsWith('/homehub_shadow_snapshot'));
      const knownRevision = JSON.parse(request.body).p_known;
      return Response.json(
        status === 200 ? { state: 'approved', revisions: known, snapshot: knownRevision ? null : snapshot } : {},
        { status },
      );
    });
    await agent.configureReplica(
      shadowConfiguration(homeSettings.cloudProject, home, 'sb_publishable_fixture', 'Replica'),
    );
    await agent.pair('node@example.test', 'fixture password');
    assert.equal(agent.dreameHistoryContext(), null);
    await agent.tick();
    assert.equal(agent.status().state, 'offline');
    assert.equal(agent.status().connectionPhase, 'catalogue');
    assert.equal(agent.replicaApi(), null);
    assert.ok(agent.dreameHistoryContext());
    status = 200;
    await agent.tick(performance.now() + 6000);
    assert.equal(agent.status().state, 'synced');
    assert.ok(agent.dreameHistoryContext());
    status = 504;
    await agent.tick(performance.now() + 3000);
    assert.equal(agent.status().state, 'offline');
    assert.equal(agent.status().connectionIssue, 'timeout');
    assert.equal(agent.replicaApi(), null);
    assert.ok(agent.dreameHistoryContext());
    refreshStatus = 504;
    await agent.tick(performance.now() + 3_550_000);
    assert.equal(agent.status().connectionPhase, 'auth');
    assert.equal(agent.status().connectionIssue, 'timeout');
    assert.ok(agent.dreameHistoryContext());
    status = 403;
    await agent.tick(performance.now() + 12000);
    assert.equal(agent.status().state, 'denied');
    assert.equal(agent.dreameHistoryContext(), null);
    assert.ok(bells.length > 0, 'the bell was attempted through the fixture transport');
  },
);

const headsFixture = (overrides = {}) => ({
  catalog: '1',
  climate: '1:a',
  lighting: '0:b',
  'climate-timers': 'j1',
  camera: 'c1',
  'dreame-default': 'd1',
  'dreame-cleaning': 'e1',
  'dreame-alias': 'f1',
  'dreame-shortcuts': 'g1',
  aircare: 'h1',
  rules: 'k1',
  'switcher-log': '0',
  'dreame-run': 'i1',
  ...overrides,
});

test(
  'with heads the agent asks one cheap question, reads the catalogue only when it changed and exposes what changed',
  {
    skip: process.platform !== 'win32',
    timeout: 90000,
  },
  async t => {
    const root = await testWorkspace(t, 'shadow-agent-heads');
    const installed = join(root, 'installed');
    await fs.mkdir(installed);
    const calls = { snapshot: 0, heads: 0 };
    let heads = headsFixture();
    let failing = false;
    let pairing;
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      res.setHeader('content-type', 'application/json');
      if (req.url === '/auth/v1/token?grant_type=password') {
        res.end(JSON.stringify({ access_token: access, refresh_token: 'refresh_fixture_0', expires_in: 3600 }));
      } else if (req.url === '/rest/v1/rpc/homehub_request_pairing') {
        pairing = body;
        res.writeHead(204).end();
      } else if (req.url === '/rest/v1/rpc/homehub_shadow_snapshot') {
        calls.snapshot++;
        res.end(JSON.stringify({ state: 'approved', revisions: known, snapshot: body.p_known ? null : snapshot }));
      } else if (req.url === '/rest/v1/rpc/homehub_sync_heads') {
        calls.heads++;
        assert.equal(body.p_node, pairing.p_node);
        if (failing) {
          res.writeHead(503).end('{}');
          return;
        }
        res.end(JSON.stringify({ state: 'approved', heads }));
      } else res.writeHead(500).end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const agent = new ShadowAgent(root, installed);
    await agent.load();
    await agent.configure(
      shadowConfiguration(`http://127.0.0.1:${server.address().port}`, home, 'sb_publishable_fixture', 'כחול'),
    );
    await agent.pair('node@example.test', 'fixture password');
    let wakes = 0;
    agent.onWake(() => {
      wakes++;
    });
    const start = performance.now();
    await agent.tick(start);
    assert.deepEqual(calls, { snapshot: 1, heads: 1 }, 'the first turn reads the catalogue and the heads once');
    assert.equal(agent.status().state, 'synced');
    assert.equal(agent.gate.due('camera'), true, 'a replica that has read nothing yet is due');
    agent.gate.started('camera');
    assert.equal(agent.gate.due('camera'), false, 'unchanged heads leave a recently read scope idle');

    await agent.tick(start + 6000);
    assert.deepEqual(calls, { snapshot: 1, heads: 2 }, 'a quiet turn asks only for the heads');
    assert.ok(agent.configuration(), 'contact stays current while the heads are unchanged');
    assert.equal(agent.gate.due('camera'), false);

    heads = headsFixture({ camera: 'c2', 'dreame-run': 'i2' });
    await agent.tick(start + 12000);
    assert.deepEqual(calls, { snapshot: 1, heads: 3 });
    assert.equal(agent.gate.due('camera'), true, 'a changed head makes exactly that scope due');
    assert.equal(agent.gate.due('dreame-run'), true);
    assert.equal(agent.gate.due('aircare'), true, 'a scope never read is still due');
    agent.gate.started('aircare');
    assert.equal(agent.gate.due('aircare'), false, 'an unchanged scope stays quiet');
    assert.ok(wakes > 0, 'a changed head wakes the supervisor loop');

    heads = headsFixture({ camera: 'c2', 'dreame-run': 'i2', catalog: '2' });
    await agent.tick(start + 18000);
    assert.equal(calls.snapshot, 1);
    await agent.tick(start + 18500);
    assert.equal(calls.snapshot, 2, 'a changed catalogue head triggers a snapshot read at once');

    for (const scope of scopes) agent.gate.started(scope);
    failing = true;
    const asked = calls.heads;
    await agent.tick(performance.now() + 6000);
    assert.equal(calls.heads, asked + 1);
    assert.deepEqual(
      scopes.filter(scope => agent.gate.due(scope)),
      [],
      'one failed question does not make the computer read everything',
    );
    assert.ok(agent.configuration(), 'one failed question does not end the contact');
    await agent.close();
  },
);

test(
  'with a bell the agent asks every five minutes, and at once when the bell rings or is lost',
  {
    skip: process.platform !== 'win32',
    timeout: 30000,
  },
  async t => {
    const root = await testWorkspace(t, 'shadow-agent-bell');
    const installed = join(root, 'installed');
    await fs.mkdir(installed);
    const calls = { snapshot: 0, heads: 0 };
    let bell;
    const agent = new ShadowAgent(root, installed, async (_address, handlers) => {
      assert.equal(bell, undefined, 'one connection is enough');
      bell = handlers;
      return { send() {}, close() {} };
    });
    t.after(() => agent.close());
    t.mock.method(globalThis, 'fetch', async (uri, request) => {
      const { pathname } = new URL(uri);
      if (pathname === '/auth/v1/token')
        return Response.json({ access_token: access, refresh_token: 'refresh_fixture_0', expires_in: 3600 });
      if (pathname.endsWith('/homehub_request_pairing')) return new Response(null, { status: 204 });
      if (pathname.endsWith('/homehub_sync_heads')) {
        calls.heads++;
        return Response.json({ state: 'approved', rank: 1, heads: headsFixture() });
      }
      calls.snapshot++;
      const first = !JSON.parse(request.body).p_known;
      return Response.json({ state: 'approved', revisions: known, snapshot: first ? snapshot : null });
    });
    await agent.configureReplica(
      shadowConfiguration(homeSettings.cloudProject, home, 'sb_publishable_fixture', 'Replica'),
    );
    await agent.pair('node@example.test', 'fixture password');
    await agent.tick();
    while (!bell) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 5));
    const topic = `realtime:home:${home}`;
    bell.message(JSON.stringify({ topic, event: 'phx_reply', payload: { status: 'ok' } }));
    assert.equal(agent.bell.healthy, true);
    await agent.tick();
    assert.deepEqual(calls, { snapshot: 1, heads: 2 }, 'a new connection asks only what changed meanwhile');
    assert.equal(agent.rank, 1);

    for (let minute = 1; minute < 5; minute++) await agent.tick(performance.now() + minute * 60_000);
    assert.deepEqual(calls, { snapshot: 1, heads: 2 }, 'nothing is asked while the bell is silent');
    await agent.tick(performance.now() + 320_000);
    assert.deepEqual(calls, { snapshot: 1, heads: 3 });

    const ring = { event: 'bell', payload: { scope: 'climate-timers' } };
    for (const scope of scopes) agent.gate.started(scope);
    bell.message(JSON.stringify({ topic, event: 'broadcast', payload: ring }));
    assert.deepEqual(
      scopes.filter(scope => agent.gate.due(scope)),
      ['climate-timers'],
    );
    await agent.tick();
    assert.deepEqual(calls, { snapshot: 1, heads: 4 });

    bell.close('gone');
    await agent.tick();
    assert.deepEqual(calls, { snapshot: 1, heads: 5 }, 'a lost bell is no evidence, so the cloud is asked');
    assert.ok(agent.replicaApi(), 'and the contact continues without it');
  },
);

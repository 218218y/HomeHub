import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { ShadowAgent, shadowConfiguration } from '../../platform/cluster/agent.mts';
import { shadowSnapshot } from '../../platform/cluster/shadow-snapshot.mts';
import { previewWindow } from '../../platform/cluster/schedule-preview.mts';
import { testWorkspace } from '../workspace.mjs';

const home = randomUUID();
const actor = randomUUID();
const device = randomUUID();
const group = randomUUID();
const access = 'fixture.' + Buffer.from(JSON.stringify({ role: 'authenticated', sub: actor })).toString('base64url') + '.signature';
const known = { catalog: 1, climate: 1, lighting: 0 };
const snapshot = {
  catalog: { kind: 'snapshot', cursor: 1, items: [{ id: device, revision: 1,
    value: { adapter: 'climate', vendorRef: '112233445566', name: 'Cooling', room: '' } }] },
  climate: { kind: 'snapshot', adapter: 'climate', cursor: 1, items: [{ id: group, kind: 'group', revision: 1,
    value: { name: 'Every room', actions: { [device]: { power: 0 } } } }] },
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
    afterUtc: '2026-12-06T00:00:00.000Z', throughUtc: '2026-12-07T00:00:00.100Z',
  });
  assert.throws(() => previewWindow('2026-12-06T00:00:00Z'), /timestamps/);
  assert.throws(() => previewWindow('2026-11-31T00:00:00Z', '2026-12-06T00:00:00Z'), /valid UTC/);
  assert.throws(() => previewWindow('2026-12-06T00:00:00Z', '2026-12-15T00:00:00Z'), /eight days/);
});

test('the Windows shadow agent persists only protected refresh state and resumes the approved node after restart', {
  skip: process.platform !== 'win32', timeout: 90000,
}, async t => {
  const root = await testWorkspace(t, 'shadow-agent');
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
        res.end(JSON.stringify({ access_token: access, refresh_token: `refresh_fixture_${refreshes}`, expires_in: 3600 }));
      } else if (req.url === '/rest/v1/rpc/homehub_request_pairing') {
        pairing = body;
        res.writeHead(204).end();
      } else if (req.url === '/rest/v1/rpc/homehub_shadow_snapshot') {
        assert.equal(body.p_node, pairing.p_node);
        if (revoked) res.writeHead(403).end('{}');
        else res.end(JSON.stringify(approved ? { state: 'approved', revisions: known, snapshot: body.p_known ? null : snapshot } : { state: 'pending' }));
      } else { assert.fail('Unexpected shadow endpoint'); }
    } catch (error) { failures.push(error); res.writeHead(500).end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let agent = new ShadowAgent(root);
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
  agent = new ShadowAgent(root);
  await agent.load();
  await agent.tick();
  assert.equal(refreshes, 1);
  assert.equal(agent.status().nodeId, proof.nodeId);
  assert.equal(agent.status().state, 'synced');
  assert.equal(agent.status().writeReady, false);
  assert.deepEqual(agent.configuration(), { revisions: known,
    devices: [{ id: device, adapter: 'climate', name: 'Cooling', room: '' }],
    climate: [{ id: group, kind: 'group', name: 'Every room', enabled: null }], lighting: [] });
  assert.deepEqual(agent.planInput('climate'), { catalog: { cursor: 1, items: snapshot.catalog.items },
    definitions: { adapter: 'climate', cursor: 1, items: snapshot.climate.items } });
  assert.deepEqual(agent.planInput('lighting'), { catalog: { cursor: 1, items: [] },
    definitions: { adapter: 'lighting', cursor: 0, items: [] } });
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
});

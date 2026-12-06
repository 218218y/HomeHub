import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { manageOwner } from '../../platform/cluster/owner.mts';
import { testWorkspace } from '../workspace.mjs';

test('the owner command uses a disposable AAL2 session and never makes an approval with AAL1', async t => {
  const actor = randomUUID();
  const home = randomUUID();
  const factor = randomUUID();
  const challenge = randomUUID();
  const proof = { node: randomUUID(), publicKey: '01'.repeat(32), code: randomUUID() };
  const importId = randomUUID();
  const devices = [{ id: randomUUID(), value: { adapter: 'climate', vendorRef: '112233445566', name: 'Test AC', room: '' } }];
  const jwt = aal => 'fixture.' + Buffer.from(JSON.stringify({ role: 'authenticated', sub: actor, aal })).toString('base64url') + '.signature';
  const routes = [];
  const failures = [];
  let grant = true;
  const server = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null;
      const send = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      routes.push(req.url);
      switch (req.url) {
        case '/auth/v1/token?grant_type=password':
          assert.deepEqual(body, { email: 'owner@example.test', password: 'pass' });
          return send({ access_token: jwt('aal1'), refresh_token: 'fixture_refresh', expires_in: 3600 });
        case '/auth/v1/user':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal1')}`);
          return send({ id: actor, factors: [{ id: factor, factor_type: 'totp', status: 'verified' }] });
        case `/auth/v1/factors/${factor}/challenge`:
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal1')}`);
          return send({ id: challenge });
        case `/auth/v1/factors/${factor}/verify`:
          assert.deepEqual(body, { code: '987654', challenge_id: challenge });
          return send({ access_token: jwt(grant ? 'aal2' : 'aal1') });
        case '/rest/v1/rpc/homehub_approve_node':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, { p_home: home, p_protocol: 1, p_node: proof.node, p_key: proof.publicKey, p_code: proof.code });
          return res.writeHead(204).end();
        case '/rest/v1/rpc/homehub_initial_import':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, { p_home: home, p_protocol: 1, p_import: importId, p_devices: devices, p_climate: [], p_lighting: [] });
          return send({ catalog: 1, climate: 0, lighting: 0 });
        case '/auth/v1/logout?scope=local':
          assert.equal(req.headers.authorization, `Bearer ${jwt(grant ? 'aal2' : 'aal1')}`);
          return res.writeHead(204).end();
        default: assert.fail('Unexpected owner management endpoint');
      }
    } catch (error) { failures.push(error); res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const args = ['approve', `http://127.0.0.1:${server.address().port}`, home, 'sb_publishable_fixture', 'owner@example.test', proof.node, proof.publicKey];
  assert.deepEqual(await manageOwner(args, ['pass', '987654', proof.code]), { nodeId: proof.node, approved: true });
  assert.equal(routes.at(-1), '/auth/v1/logout?scope=local');
  grant = false;
  await assert.rejects(manageOwner(args, ['pass', '987654', proof.code]), /MFA was not verified/);
  assert.equal(routes.filter(route => route === '/rest/v1/rpc/homehub_approve_node').length, 1);
  grant = true;
  const folder = await testWorkspace(t, 'reviewed-initial-import');
  const file = join(folder, 'before-import.json');
  const reviewed = JSON.stringify({ format: 1, origin: args[1], home, importId, devices, climate: [], lighting: [] });
  await writeFile(file, reviewed);
  const digest = createHash('sha256').update(reviewed).digest('hex');
  const importer = ['import', ...args.slice(1, 5), file, digest];
  assert.deepEqual(await manageOwner(importer, ['pass', '987654']), { catalog: 1, climate: 0, lighting: 0 });
  assert.equal(routes.at(-1), '/auth/v1/logout?scope=local');
  const requests = routes.length;
  await writeFile(file, reviewed + ' ');
  await assert.rejects(manageOwner(importer, ['pass', '987654']), /changed after review/);
  assert.equal(routes.length, requests);
  assert.deepEqual(failures, []);
});

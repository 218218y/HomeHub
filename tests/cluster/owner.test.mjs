import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { manageOwner } from '../../platform/cluster/owner.mts';
import { dreamePassScope, stageDreame } from '../../platform/cluster/dreame-sync.mts';
import { testWorkspace } from '../workspace.mjs';

test('the owner command uses a disposable AAL2 session and never makes an approval with AAL1', async t => {
  const actor = randomUUID();
  const home = randomUUID();
  const factor = randomUUID();
  const challenge = randomUUID();
  const proof = { node: randomUUID(), publicKey: '01'.repeat(32), code: randomUUID() };
  const importId = randomUUID();
  const devices = [
    { id: randomUUID(), value: { adapter: 'climate', vendorRef: '112233445566', name: 'Test AC', room: '' } },
  ];
  const mutation = {
    adapter: 'climate',
    mutationId: randomUUID(),
    expectedRevision: 0,
    changes: [{ id: randomUUID(), kind: 'group', value: { name: 'Test', actions: { [devices[0].id]: { power: 1 } } } }],
  };
  const jwt = aal =>
    'fixture.' +
    Buffer.from(JSON.stringify({ role: 'authenticated', sub: actor, aal })).toString('base64url') +
    '.signature';
  const routes = [];
  const failures = [];
  const writerTargets = [];
  const dreameDevice = randomUUID();
  const dreameShortcut = randomUUID();
  const floor = '-9223372036854775808';
  let encrypted;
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
          assert.deepEqual(body, {
            p_home: home,
            p_protocol: 1,
            p_node: proof.node,
            p_key: proof.publicKey,
            p_code: proof.code,
          });
          return res.writeHead(204).end();
        case '/rest/v1/rpc/homehub_initial_import':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, {
            p_home: home,
            p_protocol: 1,
            p_import: importId,
            p_devices: devices,
            p_climate: [],
            p_lighting: [],
          });
          return send({ catalog: 1, climate: 0, lighting: 0 });
        case '/rest/v1/rpc/homehub_definitions_read':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, { p_home: home, p_protocol: 1, p_adapter: 'climate', p_after: null });
          return send({ adapter: 'climate', kind: 'snapshot', cursor: 0, items: [] });
        case '/rest/v1/rpc/homehub_definitions_mutate':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, {
            p_home: home,
            p_protocol: 1,
            p_adapter: mutation.adapter,
            p_mutation: mutation.mutationId,
            p_expected: mutation.expectedRevision,
            p_changes: mutation.changes,
          });
          return send({ status: 'applied', cursor: 1 });
        case '/rest/v1/rpc/homehub_lighting_executor_order':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, { p_home: home, p_protocol: 1, p_nodes: [proof.node] });
          return send([proof.node]);
        case '/rest/v1/rpc/homehub_dreame_shortcut_mutate':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, {
            p_home: home,
            p_protocol: 1,
            p_device: dreameDevice,
            p_floor: floor,
            p_shortcut: dreameShortcut,
            p_mutation: encrypted.mutationId,
            p_expected: 0,
            p_value: encrypted.value,
          });
          return send({ status: 'applied', revision: 1 });
        case '/rest/v1/rpc/homehub_dreame_writer':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(
            { ...body, p_device: undefined },
            { p_home: home, p_protocol: 1, p_device: undefined, p_floor: floor, p_node: proof.node, p_allow: true },
          );
          writerTargets.push(body.p_device);
          return res.writeHead(204).end();
        case '/rest/v1/rpc/homehub_dreame_shortcuts_read':
          assert.equal(req.headers.authorization, `Bearer ${jwt('aal2')}`);
          assert.deepEqual(body, {
            p_home: home,
            p_protocol: 1,
            p_device: dreameDevice,
            p_floor: floor,
            p_after: null,
          });
          return send({ cursor: 1, head: 1, items: [{ id: dreameShortcut, revision: 1, value: encrypted.value }] });
        case '/auth/v1/logout?scope=local':
          assert.equal(req.headers.authorization, `Bearer ${jwt(grant ? 'aal2' : 'aal1')}`);
          return res.writeHead(204).end();
        default:
          assert.fail('Unexpected owner management endpoint');
      }
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const args = [
    'approve',
    `http://127.0.0.1:${server.address().port}`,
    home,
    'sb_publishable_fixture',
    'owner@example.test',
    proof.node,
    proof.publicKey,
  ];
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
  assert.equal((await manageOwner(['definitions-view', ...args.slice(1, 5), 'climate'], ['pass', '987654'])).cursor, 0);
  const edit = join(folder, 'reviewed-edit.json');
  const edited = JSON.stringify({ format: 1, origin: args[1], home, mutation });
  await writeFile(edit, edited);
  const editDigest = createHash('sha256').update(edited).digest('hex');
  const command = ['definitions-apply', ...args.slice(1, 5), edit, editDigest];
  assert.deepEqual(await manageOwner(command, ['pass', '987654']), { status: 'applied', cursor: 1 });
  assert.equal(routes.at(-1), '/auth/v1/logout?scope=local');
  const total = routes.length;
  const wrongHome = [...command];
  wrongHome[2] = randomUUID();
  await assert.rejects(manageOwner(wrongHome, ['pass', '987654']), /different home or project/);
  assert.equal(routes.length, total);
  const order = ['lighting-order', ...args.slice(1, 5), proof.node];
  await assert.rejects(manageOwner([...order, proof.node], ['pass', '987654']), /Invalid cluster-owner command/);
  assert.deepEqual(await manageOwner(order, ['pass', '987654']), { nodeOrder: [proof.node] });

  const source = join(folder, 'saved-plans.json');
  const destination = join(folder, 'pending-dreame.json');
  const saved = {
    format: 2,
    id: dreameShortcut,
    name: 'סלון ומטבח',
    mode: 'mop',
    sweepPasses: 1,
    settings: { suction: 'quiet', route: null, water: null, wetness: 16 },
    baseSignature: randomUUID(),
    strategy: 'rooms',
    calibration: {
      revision: 'map-revision',
      roomIds: [1, 6],
      tableExclusion: [100, 200, 300, 400],
      marginMm: 25,
      mopPasses: 2,
    },
  };
  const sourceContents = JSON.stringify([saved]);
  await writeFile(source, sourceContents);
  const key = randomBytes(32).toString('base64url');
  const stageArgs = [
    args[1],
    home,
    dreameDevice,
    floor,
    dreameShortcut,
    '0',
    source,
    createHash('sha256').update(sourceContents).digest('hex'),
    destination,
  ];
  const pending = await stageDreame(stageArgs, key);
  await assert.rejects(stageDreame(stageArgs, key), { code: 'EEXIST' });
  const staged = await readFile(destination, 'utf8');
  assert.ok(!staged.includes('tableExclusion') && !staged.includes('סלון'));
  encrypted = JSON.parse(staged).mutation;
  const push = ['dreame-push', ...args.slice(1, 5), destination, pending.stagedSha256];
  const view = ['dreame-view', ...args.slice(1, 5), dreameDevice, floor];
  const credentials = ['pass', '987654', key];
  assert.deepEqual(await manageOwner(push, credentials), { status: 'applied', revision: 1 });
  assert.deepEqual(await manageOwner(push, credentials), { status: 'applied', revision: 1 });
  assert.deepEqual((await manageOwner(view, credentials)).shortcuts, [
    { id: dreameShortcut, revision: 1, value: saved },
  ]);
  const beforeWrongKey = routes.length;
  await assert.rejects(
    manageOwner(push, ['pass', '987654', randomBytes(32).toString('base64url')]),
    /key does not match/,
  );
  assert.equal(routes.length, beforeWrongKey);
  const swapped = JSON.stringify({ ...JSON.parse(staged), mutation: { ...encrypted, id: randomUUID() } });
  await writeFile(destination, swapped);
  await assert.rejects(
    manageOwner([...push.slice(0, -1), createHash('sha256').update(swapped).digest('hex')], credentials),
    /failed authentication/,
  );
  assert.equal(routes.length, beforeWrongKey);
  const writer = ['dreame-replica-writer', ...args.slice(1, 5), dreameDevice, floor, proof.node, 'allow'];
  const granted = await manageOwner(writer, ['pass', '987654']);
  assert.deepEqual(granted, { device: dreameDevice, floor, nodeId: proof.node, canEdit: true });
  assert.deepEqual(writerTargets, [
    dreameDevice,
    dreamePassScope({ origin: args[1], home, device: dreameDevice, floor }).device,
  ]);
  assert.deepEqual(failures, []);
});

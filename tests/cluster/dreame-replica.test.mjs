import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { DreameReplica, reconcileDreame } from '../../platform/cluster/dreame-replica.mts';
import {
  dreamePassScope,
  dreameScope,
  dreameShortcut,
  openDreame,
  sealDreame,
} from '../../platform/cluster/dreame-sync.mts';
import { testWorkspace } from '../workspace.mjs';

test('Dreame replicas converge after disconnects and lost mutation receipts and preserve competing edits', async t => {
  const a = await testWorkspace(t, 'dreame-replica-a');
  const b = await testWorkspace(t, 'dreame-replica-b');
  const scope = dreameScope('production', randomUUID(), randomUUID(), '42');
  const key = randomBytes(32);
  const id = randomUUID();
  const plan = {
    format: 2,
    id,
    name: 'סלון ומטבח',
    mode: 'mop',
    sweepPasses: 1,
    settings: { suction: null, route: 'slow', water: null, wetness: 16, sweepRoute: 'quick' },
    baseSignature: randomUUID(),
    strategy: 'rooms',
    calibration: { revision: 'map', roomIds: [1, 6], tableExclusion: [0, 0, 100, 200], marginMm: 20, mopPasses: 2 },
  };
  const legacy = { ...plan, settings: { ...plan.settings } };
  delete legacy.settings.sweepRoute;
  assert.deepEqual(dreameShortcut(legacy, id), legacy);
  assert.deepEqual(openDreame(scope, id, sealDreame(scope, id, plan, key), key), plan);
  for (const sweepRoute of ['slow', 'intensive', null, true]) {
    assert.throws(
      () => dreameShortcut({ ...plan, settings: { ...plan.settings, sweepRoute } }, id),
      /Invalid Dreame shortcut/,
    );
  }
  assert.throws(() => dreameShortcut({ ...plan, sweepPasses: null }, id), /Invalid Dreame shortcut/);
  let cursor = 0;
  const records = new Map();
  const receipts = new Map();
  let offline = false;
  let loseReceipt = false;
  let sends = 0;
  const cloud = {
    async readDreameShortcuts() {
      if (offline) throw new Error('network unavailable');
      return { cursor, head: cursor, items: [...records.values()].filter(row => row.value !== null) };
    },
    async mutateDreameShortcut(scope, mutation) {
      sends++;
      const previous = receipts.get(mutation.mutationId);
      if (previous) {
        assert.deepEqual(mutation, previous.mutation);
        return previous.receipt;
      }
      assert.equal(records.get(mutation.id)?.revision ?? 0, mutation.expectedRevision);
      records.set(mutation.id, { id: mutation.id, revision: ++cursor, value: mutation.value });
      const receipt = { status: 'applied', revision: cursor };
      receipts.set(mutation.mutationId, { mutation, receipt });
      if (loseReceipt) throw new Error('receipt lost');
      return receipt;
    },
  };
  function local(initial) {
    return {
      generation: 'ab'.repeat(16),
      plans: initial,
      async read() {
        return structuredClone(this.plans);
      },
      async replace(expected, saved) {
        assert.deepEqual(expected, this.plans);
        this.plans = saved;
      },
    };
  }
  const source = local([plan]);
  const follower = local([]);
  const tick = (folder, device, write = true) => reconcileDreame(folder, scope, key, cloud, device, write);
  assert.equal((await tick(a, source)).pending, true);
  assert.equal(sends, 0);
  const pending = await readFile(join(a, `projection-${source.generation}.json`), 'utf8');
  assert.ok(!pending.includes('tableExclusion') && !pending.includes(plan.name));
  loseReceipt = true;
  await assert.rejects(tick(a, source), /receipt lost/);
  assert.equal(cursor, 1);
  loseReceipt = false;
  assert.equal((await tick(a, source)).pending, false);
  assert.equal(cursor, 1);
  assert.equal(sends, 2);
  assert.equal((await tick(b, null, false)).projected, false);
  await tick(b, follower, false);
  assert.deepEqual(follower.plans, [plan]);

  offline = true;
  follower.plans = [{ ...plan, name: 'local change' }];
  await assert.rejects(tick(b, follower), /network unavailable/);
  assert.equal(follower.plans[0].name, 'local change');
  offline = false;
  source.plans = [{ ...plan, name: 'concurrent cloud change' }];
  await tick(a, source);
  await tick(a, source);
  assert.deepEqual((await tick(b, follower)).conflicts, [id]);
  assert.equal(follower.plans[0].name, 'local change');
  follower.plans = structuredClone(source.plans);
  assert.deepEqual((await tick(b, follower)).conflicts, []);
  source.plans = [];
  await tick(a, source);
  await tick(a, source);
  await tick(b, follower, false);
  assert.deepEqual(follower.plans, []);
});

test('Dreame pass presets preserve asymmetric passes and stay isolated from exclusion shortcuts', async t => {
  const folder = await testWorkspace(t, 'dreame-pass-replica');
  const scope = dreameScope('production', randomUUID(), randomUUID(), '5');
  const passScope = dreamePassScope(scope);
  assert.notEqual(passScope.device, scope.device);
  assert.deepEqual(dreamePassScope(scope), passScope);
  const key = randomBytes(32);
  const id = randomUUID();
  const value = {
    format: 1,
    id,
    name: 'Kitchen only',
    mode: 'sweepThenMop',
    sweepPasses: 1,
    mopPasses: 3,
    mapRevision: 'revision-floor-5',
    target: { scope: 'rooms', rooms: [6, 1] },
  };
  const encrypted = sealDreame(passScope, id, value, key, 'passes');
  assert.throws(() => openDreame(scope, id, encrypted, key, 'passes'), /does not match/);
  assert.throws(() => openDreame(passScope, id, encrypted, key), /failed authentication or validation/);
  assert.throws(
    () => sealDreame(passScope, id, { ...value, mopPasses: 4 }, key, 'passes'),
    /Invalid Dreame pass preset/,
  );
  let plans = [];
  const local = {
    generation: 'cd'.repeat(16),
    async read() {
      return plans;
    },
    async replace(expected, desired) {
      assert.deepEqual(expected, plans);
      plans = desired;
    },
  };
  const cloud = {
    async readDreameShortcuts(scope) {
      assert.deepEqual(scope, passScope);
      return { cursor: 1, head: 1, items: [{ id, revision: 1, value: encrypted }] };
    },
    async mutateDreameShortcut() {
      assert.fail('A follower must not publish preset changes');
    },
  };
  assert.equal((await reconcileDreame(folder, passScope, key, cloud, local, false, 'passes')).count, 1);
  assert.deepEqual(plans, [value]);
  assert.ok(!(await readFile(join(folder, 'cloud.json'), 'utf8')).includes(value.name));
});

test(
  'switching an approved Dreame replica to edit preserves the baseline and a pending edit across restart',
  {
    skip: process.platform !== 'win32',
  },
  async t => {
    const folder = await testWorkspace(t, 'dreame-sync-mode');
    const scope = dreameScope('production', randomUUID(), randomUUID(), '5');
    const id = randomUUID();
    const key = randomBytes(32);
    const preset = {
      format: 1,
      id,
      name: 'First copy',
      mode: 'sweepThenMop',
      sweepPasses: 1,
      mopPasses: 2,
      mapRevision: 'verified-map',
      target: { scope: 'all' },
    };
    const passes = dreamePassScope(scope);
    let plans = [];
    let writes = 0;
    const local = {
      generation: 'af'.repeat(16),
      async read() {
        return structuredClone(plans);
      },
      async replace(expected, next) {
        assert.deepEqual(expected, plans);
        plans = next;
      },
    };
    const cloud = {
      async readDreameShortcuts(requested) {
        if (requested.device !== passes.device) return { cursor: 0, head: 0, items: [] };
        return { cursor: 1, head: 1, items: [{ id, revision: 1, value: initial }] };
      },
      async mutateDreameShortcut(requested, pending) {
        assert.deepEqual(requested, passes);
        assert.equal(pending.expectedRevision, 1);
        assert.equal(openDreame(passes, id, pending.value, key, 'passes').name, 'Edited copy');
        writes++;
        return { status: 'applied', revision: 2 };
      },
    };
    const initial = sealDreame(passes, id, preset, key, 'passes');
    const endpoint = (_device, _map, collection) => (collection === 'passes' ? local : null);
    const first = new DreameReplica(folder);
    await first.configure({ ...scope, localDevice: scope.device, publish: false }, key.toString('base64url'));
    await first.tick(() => cloud, endpoint);
    assert.deepEqual(plans, [preset]);
    plans = [{ ...preset, name: 'Edited copy' }];
    await first.setMode('edit');
    await first.tick(() => cloud, endpoint);
    assert.equal(first.status().mode, 'edit');
    assert.equal(first.status().passes.pending, true);
    assert.equal(writes, 0);
    await first.setMode('pull');
    await first.close();
    const restarted = new DreameReplica(folder);
    await restarted.load();
    assert.equal(restarted.status().mode, 'pull');
    await restarted.tick(() => cloud, endpoint);
    assert.equal(writes, 0);
    await restarted.setMode('edit');
    await restarted.tick(() => cloud, endpoint);
    assert.equal(writes, 1);
    await restarted.close();
  },
);

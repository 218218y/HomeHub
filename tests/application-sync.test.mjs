import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { ApplicationSync } from '../platform/application-sync.mts';
import { applicationTasks } from '../platform/cluster/application-tasks.mts';
import { replicaScope } from '../platform/cluster/settings-replica.mts';
import { scopes, SyncGate } from '../platform/cluster/sync-gate.mts';
import { Incidents } from '../platform/incidents.mts';
import { OperationCoordinator } from '../platform/operation-coordinator.mts';

const api = { origin: 'https://project.supabase.co', home: 'home' };
const heads = Object.fromEntries(scopes.map(scope => [scope, 'a']));

async function fixture(t, tasks, workers = []) {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-sync-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const failures = [];
  const state = { folder, api };
  const gate = new SyncGate();
  gate.setPace(60_000);
  gate.onOutcome((scope, error) => error && failures.push(scope));
  const coordinator = new OperationCoordinator(() => false);
  const incidents = new Incidents(
    (id, action) => failures.push(id + '/' + action),
    () => {},
  );
  const sync = new ApplicationSync(
    tasks.map(task => ({ component: 'camera', scope: 'camera', files: ['edits.json'], ...task })),
    workers,
    { gate, coordinator, incidents, folder: () => state.folder, api: () => state.api, rank: () => 1 },
  );
  const pass = async () => {
    for (const step of sync.steps()) await step.run();
    await coordinator.waitForIdle(5000);
  };
  return { folder, state, gate, coordinator, sync, failures, pass };
}

test('a task reads once, and again when its application or the cloud changes something', async t => {
  let reads = 0;
  const { folder, gate, pass } = await fixture(t, [{ read: async () => void reads++ }]);
  await pass();
  gate.observe(heads, 60_000);
  await pass();
  assert.equal(reads, 1);
  await writeFile(join(folder, 'edits.json'), '{}');
  await pass();
  assert.equal(reads, 2);
  gate.observe({ ...heads, camera: 'b' }, 60_000);
  await pass();
  await pass();
  assert.equal(reads, 3);
});

test('an application that received a new data folder gets its copies again, and a restart alone reads nothing', async t => {
  const read = async folder => writeFile(join(folder, 'cloud.json'), '{}');
  let reads = 0;
  const { state, folder, gate, pass } = await fixture(t, [{ read: async folder => (reads++, read(folder)) }]);
  await pass();
  gate.observe(heads, 60_000);
  state.folder = null;
  await pass();
  state.folder = folder;
  await pass();
  assert.equal(reads, 1);
  state.folder = join(folder, 'updated');
  await mkdir(state.folder);
  await pass();
  await pass();
  assert.equal(reads, 2);
  assert.equal(await readFile(join(state.folder, 'cloud.json'), 'utf8'), '{}');
});

test('work that is left over continues in the next pass, and a failed read is reported by the gate', async t => {
  const answers = [false, true];
  let reads = 0;
  const { gate, failures, pass } = await fixture(t, [
    {
      read: async () => {
        reads++;
        if (!answers.length) throw new Error('offline');
        return answers.shift();
      },
    },
  ]);
  gate.observe(heads, 60_000);
  await pass();
  await pass();
  await pass();
  assert.equal(reads, 2);
  gate.observe({ ...heads, camera: 'b' }, 60_000);
  await pass();
  assert.deepEqual([reads, failures], [3, ['camera']]);
});

test('a stopped application, a missing approval and maintenance keep the cloud out', async t => {
  let reads = 0;
  const { state, coordinator, pass, folder, sync } = await fixture(t, [{ read: async () => void reads++ }]);
  state.folder = null;
  await pass();
  state.folder = folder;
  state.api = null;
  await pass();
  state.api = api;
  let finish;
  const maintenance = coordinator.run(['camera'], 'update', () => new Promise(resolve => (finish = resolve)));
  for (const step of sync.steps()) await step.run();
  await settle();
  assert.equal(reads, 0);
  finish();
  await maintenance;
  await pass();
  assert.equal(reads, 1);
});

test('all work of one application shares one pass, and each part fails alone', async t => {
  const order = [];
  let owned;
  const { coordinator, failures, pass, state } = await fixture(
    t,
    [
      { read: async () => order.push('camera') },
      { scope: 'aircare', read: async () => Promise.reject(new Error('offline')) },
      { scope: 'climate', read: async () => order.push('climate') },
    ],
    [
      {
        component: 'camera',
        name: 'replica',
        run() {
          owned = !coordinator.canReconcile('camera');
          order.push('replica');
          throw new Error('broken');
        },
      },
    ],
  );
  await pass();
  assert.equal(owned, true);
  assert.deepEqual(order, ['replica', 'camera', 'climate']);
  assert.deepEqual(failures.sort(), ['aircare', 'camera/replica']);
  // The worker decides for itself, so it is asked even while the application is stopped.
  state.folder = null;
  await pass();
  assert.equal(order.filter(name => name === 'replica').length, 2);
});

test('an urgent task reads without a known change, but keeps its spacing', async t => {
  let reads = 0;
  const { gate, pass } = await fixture(t, [
    { read: async () => void reads++, urgent: async () => true, spacing: 60_000 },
  ]);
  gate.observe(heads, 60_000);
  await pass();
  await pass();
  assert.equal(reads, 1);
  const eager = await fixture(t, [{ read: async () => void reads++, urgent: async () => true }]);
  eager.gate.observe(heads, 60_000);
  await eager.pass();
  await eager.pass();
  assert.equal(reads, 3);
});

test('a timed copy is renewed only while the cloud is known not to have changed', async t => {
  const { folder, gate, pass } = await fixture(t, [{ read: async () => {}, timed: 'cloud.json' }]);
  const file = join(folder, 'cloud.json');
  const readAt = async () => JSON.parse(await readFile(file, 'utf8')).readAt;
  await writeFile(file, JSON.stringify({ scope: replicaScope(api), readAt: 1 }));
  gate.succeeded('camera');
  gate.started('camera');
  await pass();
  assert.equal(await readAt(), 1);
  gate.observe(heads, 60_000);
  await pass();
  const renewed = await readAt();
  assert.ok(renewed > 1);
  await pass();
  assert.equal(await readAt(), renewed);
});

test('every scope of the cloud heads that a file replica serves is registered once', () => {
  const tasks = applicationTasks({ aircare: 1 });
  const elsewhere = new Set(['catalog', 'dreame-shortcuts', 'dreame-run', 'rules']);
  assert.deepEqual(tasks.map(({ scope }) => scope).sort(), scopes.filter(scope => !elsewhere.has(scope)).sort());
});

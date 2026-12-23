import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { EventJournal } from '../platform/event-journal.mts';
import { applicationHealth, HealthMonitor, portOwnership, recoveryDecision } from '../platform/health-monitor.mts';
import { OperationCoordinator } from '../platform/operation-coordinator.mts';
import { LightingPreparation } from '../platform/lighting-preparation.mts';
import { allowedWebCommand } from '../platform/supervisor-policy.mts';
import { RestoreCoordinator } from '../platform/restore-coordinator.mts';
import { TransactionManager } from '../platform/transaction-manager.mts';
import { isComponentState, sameVersion } from '../platform/component-state.mts';
import { attemptCameraEngine, health, recoverCameraEngine } from '../platform/processes.mts';
import { runtimeRegistry } from '../platform/runtime-contract.mts';

test('component state uses the same version pointer at activation and recovery boundaries', () => {
  const active = { buildId: 'a'.repeat(32), generation: 'b'.repeat(32) };
  assert.equal(isComponentState({ active, previous: null, desired: 'running' }), true);
  assert.equal(isComponentState({ active, previous: { ...active, generation: '../old' }, desired: 'running' }), false);
  assert.equal(isComponentState({ active, previous: null, desired: 'unknown' }), false);
  assert.equal(sameVersion(active, { ...active }), true);
  assert.equal(sameVersion(active, { ...active, generation: 'c'.repeat(32) }), false);
});

test('maintenance reserves all of its components and remains independent of other components', async () => {
  const held = new Set(['camera']);
  const operations = new OperationCoordinator(id => held.has(id));
  const wait = Promise.withResolvers();
  const write = operations.run(['hub', 'lighting'], 'backup', () => wait.promise);
  assert.equal(operations.inMaintenance('hub'), true);
  assert.equal(operations.blocksRouting('hub'), false);
  assert.equal(operations.onlineMaintenance('hub'), true);
  assert.equal(operations.canReconcile('lighting'), false);
  assert.equal(await operations.run(['switcher'], 'restart', async () => 'independent'), 'independent');
  await assert.rejects(
    operations.run(['camera', 'switcher'], 'restore', async () => assert.fail('overlap')),
    /Restore recovery/,
  );
  await assert.rejects(
    operations.run(['lighting'], 'stop', async () => assert.fail('overlap')),
    /Component is busy/,
  );
  assert.throws(() => operations.beginShutdown(), /Component is busy/);
  wait.resolve();
  await write;
  assert.equal(operations.hasMaintenance, false);
  assert.equal(operations.canReconcile('hub'), true);
});

test('a background reconcile keeps a component in service and maintenance does not', async () => {
  const held = new Set();
  const operations = new OperationCoordinator(id => held.has(id));
  assert.equal(operations.isServing('dreame'), true);
  const reconcile = Promise.withResolvers();
  const background = operations.run(['dreame'], 'reconcile', () => reconcile.promise);
  assert.equal(operations.canReconcile('dreame'), false);
  assert.equal(operations.isServing('dreame'), true);
  const restart = operations.run(['dreame'], 'restart', async () => {
    assert.equal(operations.isServing('dreame'), false);
  });
  assert.equal(operations.isServing('dreame'), false, 'a waiting operation takes the component out of service');
  reconcile.resolve();
  await background;
  await restart;
  assert.equal(operations.isServing('dreame'), true);
  held.add('dreame');
  assert.equal(operations.isServing('dreame'), false);
});

test('Lighting preparation persists before draining, blocks reconcile and restores only existing intent', async () => {
  const id = 'a'.repeat(32);
  let installed = {
    active: { buildId: 'b'.repeat(32), generation: 'c'.repeat(32) },
    desired: 'running',
    previous: null,
  };
  let record = null;
  let listener = true;
  let foreign = false;
  let failDrain = true;
  let failRemove = false;
  const actions = {
    read: async () => record,
    async write(value) {
      record = structuredClone(value);
    },
    async remove() {
      if (failRemove) throw new Error('record locked');
      record = null;
    },
    async active() {
      return structuredClone(installed);
    },
    async drain() {
      assert.ok(['preparing', 'quiesced'].includes(record?.phase), 'durable intent must precede stopping');
      if (failDrain) throw new Error('graceful shutdown unconfirmed');
      listener = false;
    },
    async assertFree() {
      if (listener || foreign) throw new Error('port not released');
    },
  };
  let hold = new LightingPreparation(actions);
  const coordinator = new OperationCoordinator(
    () => false,
    component => component === 'lighting' && hold.held,
  );
  const prepare = candidate => coordinator.run(['lighting'], 'dev-lighting-prepare', () => hold.prepare(candidate));
  const release = candidate => coordinator.run(['lighting'], 'dev-lighting-release', () => hold.release(candidate));
  await hold.load();
  await assert.rejects(prepare(id), /shutdown unconfirmed/);
  assert.equal(record.phase, 'preparing');
  assert.equal(coordinator.canReconcile('lighting'), false);
  assert.equal(coordinator.blocksRouting('lighting'), true);
  assert.equal(coordinator.canReconcile('camera'), true);
  await assert.rejects(
    coordinator.run(['lighting'], 'update', async () => assert.fail()),
    /active DEV preparation/,
  );
  await assert.rejects(
    coordinator.run(['hub', 'lighting'], 'backup', async () => assert.fail()),
    /active DEV preparation/,
  );
  await assert.rejects(release(id), /port not released/);
  await assert.rejects(prepare('d'.repeat(32)), /Another Lighting preparation/);
  failDrain = false;
  assert.equal((await prepare(id)).status, 'quiesced');
  const productionBefore = structuredClone(installed);
  hold = new LightingPreparation(actions);
  await hold.load();
  assert.equal(hold.report.status, 'recovery-required');
  assert.equal(coordinator.canReconcile('lighting'), false);
  await assert.rejects(release('d'.repeat(32)), /does not match/);
  foreign = true;
  await assert.rejects(release(id), /port not released/);
  foreign = false;
  failRemove = true;
  await assert.rejects(release(id), /record locked/);
  assert.equal(coordinator.blocksRouting('lighting'), true);
  failRemove = false;
  assert.equal((await release(id)).status, 'clear');
  assert.deepEqual(installed, productionBefore);
  assert.equal(coordinator.canReconcile('lighting'), true);

  installed = { ...installed, desired: 'stopped' };
  assert.equal((await prepare(id)).desired, 'stopped');
  installed = { ...installed, active: { ...installed.active, generation: 'f'.repeat(32) } };
  await assert.rejects(release(id), /version or desired state changed/);
  assert.equal(coordinator.canReconcile('lighting'), false);
  assert.equal(installed.desired, 'stopped');
  for (const command of ['dev-lighting-status', 'dev-lighting-prepare', 'dev-lighting-release']) {
    assert.equal(allowedWebCommand(command, 'lighting'), false);
  }
});

test('an unreadable Lighting preparation journal prevents reconciliation', async () => {
  const unexpected = async () => assert.fail('Unexpected Lighting preparation side effect');
  const hold = new LightingPreparation({
    async read() {
      return { schema: 99 };
    },
    write: unexpected,
    remove: unexpected,
    active: unexpected,
    drain: unexpected,
    assertFree: unexpected,
  });
  await hold.load();
  assert.equal(hold.held, true);
  assert.equal(hold.report.status, 'recovery-required');
  await assert.rejects(hold.prepare('a'.repeat(32)), /must be recovered/);
  await assert.rejects(hold.release('a'.repeat(32)), /does not match/);
});

test('a manual action waits for reconciliation and shutdown drains any active reconciliation', async () => {
  const operations = new OperationCoordinator(() => false);
  const done = Promise.withResolvers();
  const check = operations.run(['hub'], 'reconcile', () => done.promise);
  const manual = operations.run(['hub'], 'restart', async () => assert.fail('shutdown accepted a new action'));
  const rejectedManual = assert.rejects(manual, /Component is busy/);
  assert.equal(operations.hasMaintenance, false);
  operations.beginShutdown();
  assert.equal(operations.canReconcile('camera'), false);
  let closed = false;
  const close = operations.waitForIdle().then(() => {
    closed = true;
  });
  assert.equal(closed, false);
  done.resolve();
  await Promise.all([check, close, rejectedManual]);
  assert.equal(closed, true);
});

test('waiting maintenance reserves its entire group ahead of fresh reconciliation', async () => {
  const operations = new OperationCoordinator(() => false);
  const check = Promise.withResolvers();
  const live = operations.run(['hub'], 'reconcile', () => check.promise);
  const maintenance = operations.run(['hub', 'camera'], 'restore', async () => 'completed');
  assert.equal(operations.canReconcile('camera'), false);
  assert.equal(operations.canReconcile('switcher'), true);
  check.resolve();
  await live;
  await assert.rejects(
    operations.run(['hub'], 'reconcile', async () => assert.fail()),
    /busy/,
  );
  assert.equal(await maintenance, 'completed');
});

test('shutdown drains events immediately after a repaired journal without waiting for the retry interval', async () => {
  let unavailable = true;
  let stored = [];
  const journal = new EventJournal({
    async read() {
      return stored;
    },
    async write(entries) {
      if (unavailable) throw new Error('locked');
      stored = entries;
    },
  });
  await journal.record('camera', 'update', 'ready');
  unavailable = false;
  await journal.record('camera', 'shutdown', 'forced');
  assert.equal(stored.length, 0);
  assert.equal(await journal.drain(), 0);
  assert.deepEqual(
    stored.map(entry => entry.action),
    ['update', 'shutdown'],
  );
  unavailable = true;
  await journal.record('hub', 'shutdown', 'forced');
  assert.equal(await journal.drain(200), 1);
});

test('restore recovery retains known scope during an I/O failure and runs one retry at a time', async () => {
  let failRead = true;
  let failRecover = true;
  let attempts = 0;
  const resumed = [];
  const restore = new RestoreCoordinator(['hub', 'camera', 'switcher'], {
    async load() {
      if (failRead) throw new Error('read failed');
      return { entries: [{ id: 'camera' }] };
    },
    async recover() {
      attempts++;
      if (failRecover) throw new Error('state write failed');
    },
    async recovered(id, restart) {
      resumed.push([id, restart]);
    },
  });
  await restore.check(true);
  assert.deepEqual(restore.report, { status: 'journalUnavailable', components: ['hub', 'camera', 'switcher'] });
  failRead = false;
  await restore.check();
  assert.deepEqual(restore.report, { status: 'recoveryRequired', components: ['camera'] });
  failRead = true;
  await restore.check();
  assert.equal(restore.holds('hub'), false);
  assert.equal(restore.holds('camera'), true);
  failRead = false;
  failRecover = false;
  const first = restore.check(false, true);
  assert.equal(first, restore.check());
  await first;
  assert.equal(attempts, 2);
  assert.deepEqual(resumed, [['camera', true]]);
  assert.deepEqual(restore.report, { status: 'clear', components: [] });
});

test('health distinguishes capability degradation, old observations and unknown Windows port ownership', () => {
  const health = new HealthMonitor();
  const listener = { protocol: 'TCP', port: 38737, pid: 200, loopback: true };
  const facts = {
    desired: 'running',
    processId: 200,
    portOwnership: portOwnership([listener], 38737, 200),
    pointerMatches: true,
    invalid: false,
    recoveryReason: null,
    inMaintenance: false,
  };
  const expected = { service: 'camera-hub', version: '1.0.0', processId: 200, offline: false, readyField: 'ready' };
  const payload = {
    service: expected.service,
    version: expected.version,
    processId: 200,
    ready: true,
    degradation: 'addressRecoveryPending',
  };
  health.record('camera', applicationHealth('camera', expected, { ok: true, json: payload }, true), 1000);
  assert.equal(health.describe('camera', facts, 16000).status, 'degraded');
  assert.equal(health.describe('camera', facts, 16000).reason, 'addressRecoveryPending');
  assert.equal(health.describe('camera', facts, 16000).routable, true);
  const cleanup = applicationHealth(
    'camera',
    expected,
    { ok: true, json: { ...payload, degradation: 'archiveCacheCleanupPending' } },
    true,
  );
  assert.equal(cleanup.reason, 'archiveCacheCleanupPending');
  assert.equal(cleanup.ready, true);
  for (const degradation of ['unverifiedBuild', 'nativeDeviceUnavailable']) {
    const observation = applicationHealth('camera', expected, { ok: true, json: { ...payload, degradation } }, true);
    assert.equal(observation.reason, degradation);
    assert.equal(observation.ready, true);
    assert.equal(observation.degraded, true);
  }
  assert.equal(health.describe('camera', facts, 16001).reason, 'healthStatusExpired');
  assert.equal(health.describe('camera', { ...facts, portOwnership: 'unknown' }, 2000).readiness, null);
  for (const [rows, expectedStatus] of [
    [[], 'degraded'],
    [[{ ...listener, pid: 201 }], 'conflict'],
    [[listener, { ...listener, loopback: false }], 'conflict'],
  ]) {
    const decision = health.describe('camera', { ...facts, portOwnership: portOwnership(rows, 38737, 200) }, 2000);
    assert.equal(decision.status, expectedStatus);
    assert.equal(decision.routable, false);
  }
  assert.equal(health.describe('camera', { ...facts, pointerMatches: false }, 2000).routable, false);
  assert.equal(
    health.describe('camera', { ...facts, recoveryReason: 'restoreRecoveryRequired', portOwnership: 'foreign' }, 2000)
      .status,
    'maintenance',
  );
  assert.equal(
    health.describe('camera', { ...facts, recoveryReason: 'versionRecoveryRequired' }, 2000).readiness,
    null,
  );
  assert.equal(
    applicationHealth('camera', expected, { ok: true, json: { ...payload, processId: 201 } }, true).live,
    false,
  );
  assert.equal(
    applicationHealth('camera', { ...expected, offline: true }, { ok: true, json: payload }, true).ready,
    false,
  );
  health.fail('camera', 'processExited', 2000);
  assert.equal(health.isBackoff('camera', 3999), true);
  assert.equal(health.isBackoff('camera', 4000), false);
  assert.equal(
    health.describe('camera', { ...facts, processId: null, portOwnership: 'unbound' }, 4000).status,
    'retrying',
  );
});

test('cold-start engine failure is isolated during normal runtime and fatal during package verification', async () => {
  const missing = Object.assign(new Error('fixture executable is missing'), { code: 'ENOENT' });
  const group = {
    startEngine: async () => {
      throw missing;
    },
  };
  await assert.rejects(attemptCameraEngine(group, true), missing);
  await attemptCameraEngine(group, false);
  assert.equal(group.engineStartFailure, 'engineBinaryMissing');
  assert.ok(group.engineRetryAt > Date.now());
  group.startEngine = async () => {};
  await attemptCameraEngine(group, false);
  assert.equal(group.engineStartFailure, undefined);
});

test('Camera remains routable and only the engine restarts when go2rtc exits', async t => {
  const registry = runtimeRegistry(
    JSON.parse(await readFile(new URL('../config/apps.json', import.meta.url), 'utf8')),
    {},
  );
  let independentNative = true;
  let started = 0;
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify({
        service: 'camera-hub',
        version: '1.0.0',
        processId: process.pid,
        independentNative,
        ready: independentNative,
        degradation: 'engineUnavailable',
      }),
    ),
  );
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  registry.ports.camera = server.address().port;
  const group = {
    app: { pid: process.pid },
    release: { version: '1.0.0' },
    startEngine: async () => {
      started++;
    },
  };
  const rows = [{ protocol: 'TCP', port: registry.ports.camera, pid: process.pid, loopback: true }];
  const result = await health('camera', registry, group, rows);
  assert.deepEqual(result, {
    live: true,
    ready: true,
    degraded: true,
    engine: false,
    reason: 'engineListenerNotOwned',
  });
  assert.equal(recoveryDecision(null, result, 1000).restart, false);
  const conflict = [...rows, { protocol: 'TCP', port: registry.ports.go2rtc, pid: process.pid, loopback: true }];
  assert.equal((await health('camera', registry, group, conflict)).ready, false);
  await recoverCameraEngine(registry, group, conflict, result);
  assert.equal(started, 0);
  await recoverCameraEngine(registry, group, rows, result);
  await recoverCameraEngine(registry, group, rows, result);
  assert.equal(started, 1);
  assert.equal((await health('camera', registry, { ...group, offline: true }, rows)).ready, false);
  independentNative = false;
  assert.equal((await health('camera', registry, group, rows)).ready, false);
});

test('event logging retains completed operations through a read or write failure', async () => {
  let stored = '{damaged';
  let blocked = true;
  const journal = new EventJournal({
    async read() {
      return typeof stored === 'string' ? JSON.parse(stored) : stored;
    },
    async write(entries) {
      if (blocked) throw new Error('locked');
      stored = entries;
    },
  });
  await journal.record('hub', 'update', 'ready');
  assert.equal(stored, '{damaged');
  assert.deepEqual(journal.report, { status: 'journalUnavailable', pending: 1, discarded: 0 });
  stored = [];
  await journal.flush(Infinity);
  assert.equal(journal.report.pending, 1);
  blocked = false;
  await journal.flush(Infinity);
  assert.equal(journal.report.status, 'ready');
  assert.deepEqual(
    (await journal.entries()).map(entry => [entry.id, entry.outcome]),
    [['hub', 'ready']],
  );
});

test('version recovery distinguishes durable commit, malformed journals and an unrelated pointer', async () => {
  const from = { buildId: 'a'.repeat(32), generation: 'b'.repeat(32) };
  const candidate = { buildId: 'a'.repeat(32), generation: 'c'.repeat(32) };
  const journals = new Map([['camera', {}]]);
  let active = from;
  let locked = true;
  const reports = [];
  const transactions = new TransactionManager({
    async read(id) {
      return journals.get(id) ?? null;
    },
    async active() {
      return active;
    },
    async write(id, entry) {
      journals.set(id, entry);
    },
    async remove(id) {
      if (locked) throw new Error('locked');
      journals.delete(id);
    },
    async report(id, outcome) {
      reports.push([id, outcome]);
    },
  });
  assert.equal(await transactions.check('camera'), 'journalUnavailable');
  assert.equal(transactions.blocksRuntime('camera'), true);
  await transactions.begin('hub', from, candidate);
  active = candidate;
  assert.equal(await transactions.finish('hub'), false);
  assert.equal(await transactions.check('hub'), 'cleanupPending');
  assert.equal(transactions.blocksRuntime('hub'), false);
  active = { ...candidate, generation: 'd'.repeat(32) };
  assert.equal(await transactions.check('hub'), 'pointerMismatch');
  assert.ok(journals.has('hub'));
  locked = false;
  active = candidate;
  assert.equal(await transactions.check('hub'), undefined);
  assert.deepEqual(reports, [['hub', 'commitRecovered']]);
  assert.equal(transactions.blocksRuntime('camera'), true);
});

test('restore resume failures leave the durable recovery resolved and other components resume', async () => {
  const restored = [];
  const restore = new RestoreCoordinator(['hub', 'camera'], {
    async load() {
      return { entries: [{ id: 'hub' }, { id: 'camera' }] };
    },
    async recover() {},
    async recovered(id) {
      if (id === 'hub') throw new Error('startup');
      restored.push(id);
    },
  });
  await restore.check(true, true);
  assert.deepEqual(restored, ['camera']);
  assert.equal(restore.report.status, 'clear');
  assert.deepEqual(restore.resumeFailures, ['hub']);
});

test('shutdown drain deadline uses elapsed time even if the wall clock is frozen', async t => {
  const coordinator = new OperationCoordinator(() => false);
  const active = Promise.withResolvers();
  const running = coordinator.run(['lighting'], 'reconcile', () => active.promise);
  coordinator.beginShutdown();
  t.mock.method(Date, 'now', () => 0);
  // A watchdog releases the fixture even if the implementation uses the frozen clock.
  const watchdog = setTimeout(active.resolve, 350);
  try {
    await assert.rejects(coordinator.waitForIdle(20), /Timed out waiting/);
  } finally {
    clearTimeout(watchdog);
    active.resolve();
    await running;
  }
  await coordinator.waitForIdle(20);
});

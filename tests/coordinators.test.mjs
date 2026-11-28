import assert from 'node:assert/strict';
import test from 'node:test';
import { applicationHealth, HealthMonitor } from '../platform/health-monitor.mts';
import { OperationCoordinator } from '../platform/operation-coordinator.mts';
import { RestoreCoordinator } from '../platform/restore-coordinator.mts';

test('maintenance reserves all of its components and remains independent of other components', async () => {
  const held = new Set(['camera']);
  const operations = new OperationCoordinator(id => held.has(id));
  const wait = Promise.withResolvers();
  const write = operations.run(['hub', 'lighting'], 'backup', () => wait.promise);
  assert.equal(operations.inMaintenance('hub'), true);
  assert.equal(operations.canReconcile('lighting'), false);
  assert.equal(await operations.run(['switcher'], 'restart', async () => 'independent'), 'independent');
  await assert.rejects(operations.run(['camera', 'switcher'], 'restore', async () => assert.fail('overlap')), /Restore recovery/);
  await assert.rejects(operations.run(['lighting'], 'stop', async () => assert.fail('overlap')), /Component is busy/);
  assert.throws(() => operations.beginShutdown(), /Component is busy/);
  wait.resolve();
  await write;
  assert.equal(operations.hasMaintenance, false);
  assert.equal(operations.canReconcile('hub'), true);
});

test('a manual action waits for reconciliation and shutdown drains any active reconciliation', async () => {
  const operations = new OperationCoordinator(() => false);
  const done = Promise.withResolvers();
  const check = operations.run(['hub'], 'reconcile', () => done.promise);
  const manual = operations.run(['hub'], 'restart', async () => assert.fail('shutdown accepted a new action'));
  assert.equal(operations.hasMaintenance, false);
  operations.beginShutdown();
  assert.equal(operations.canReconcile('camera'), false);
  let closed = false;
  const close = operations.waitForIdle().then(() => { closed = true; });
  assert.equal(closed, false);
  done.resolve();
  await Promise.all([check, close, assert.rejects(manual, /Component is busy/)]);
  assert.equal(closed, true);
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
    async recovered(id, restart) { resumed.push([id, restart]); },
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
  const facts = { desired: 'running', processId: 200, occupantPid: 200,
    invalid: false, portsKnown: true, recoveryHeld: false, inMaintenance: false };
  const expected = { service: 'camera-hub', version: '1.0.0', processId: 200, offline: false, readyField: 'ready' };
  const payload = { service: expected.service, version: expected.version, processId: 200, ready: true,
    degradation: 'addressRecoveryPending' };
  health.record('camera', applicationHealth('camera', expected, { ok: true, json: payload }, true), 1000);
  assert.equal(health.describe('camera', facts, 16000).status, 'degraded');
  assert.equal(health.describe('camera', facts, 16000).reason, 'addressRecoveryPending');
  assert.equal(health.isReady('camera', 16000), true);
  assert.equal(health.describe('camera', facts, 16001).reason, 'healthStatusExpired');
  assert.equal(health.describe('camera', { ...facts, portsKnown: false }, 2000).readiness, null);
  assert.equal(health.describe('camera', { ...facts, occupantPid: 201 }, 2000).status, 'conflict');
  assert.equal(health.describe('camera', { ...facts, recoveryHeld: true, occupantPid: 201 }, 2000).status, 'maintenance');
  assert.equal(health.describe('camera', { ...facts, recoveryHeld: true }, 2000).readiness, null);
  assert.equal(applicationHealth('camera', expected, { ok: true, json: { ...payload, processId: 201 } }, true).live, false);
  assert.equal(applicationHealth('camera', { ...expected, offline: true }, { ok: true, json: payload }, true).ready, false);
  health.fail('camera', 'processExited', 2000);
  assert.equal(health.isBackoff('camera', 3999), true);
  assert.equal(health.isBackoff('camera', 4000), false);
  assert.equal(health.describe('camera', { ...facts, processId: null, occupantPid: null }, 4000).status, 'retrying');
});

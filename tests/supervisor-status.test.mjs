import assert from 'node:assert/strict';
import test from 'node:test';
import { componentReport, gatewayTarget, supportReport } from '../platform/supervisor-status.mts';

const registry = {
  ports: { hub: 38732, camera: 38737, go2rtc: 38736, climate: 38740 },
  apps: {
    hub: { label: 'Hub', page: '/' },
    camera: { label: 'Camera', page: '/cameras/' },
    climate: { label: 'Climate', page: '/', gateway: false },
  },
};
const release = { buildId: 'b'.repeat(32), version: '1.2.3', apiVersion: 1 };
const health = {
  status: 'ready',
  reason: null,
  portOwnership: 'owned',
  routable: true,
  checkedAt: null,
  liveness: true,
  readiness: true,
  engineReady: true,
  recovery: null,
  inMaintenance: false,
};
const inspection = { current: { desired: 'running' }, group: undefined, processId: 7, health, target: null };
const none = { active: null, previous: null };

test('the gateway reaches an application only while it is healthy, mountable and not held', () => {
  const target = (id, change = {}) =>
    gatewayTarget(registry, id, { routable: true, release: { ...release, gatewayPath: 1 }, held: false, ...change });
  assert.equal(target('camera'), 'http://127.0.0.1:38737');
  assert.equal(target('camera', { routable: false }), null);
  assert.equal(target('camera', { held: true }), null);
  assert.equal(target('camera', { release }), null, 'an older release has no mounted path');
  assert.equal(target('camera', { release: undefined }), null);
  assert.equal(target('climate'), null, 'the registry keeps it out of the gateway');
  assert.equal(target('hub', { release }), 'http://127.0.0.1:38732', 'the Hub keeps its own addresses');
  assert.equal(target('hub', { held: true }), null);
});

test('an application is described from one inspection, and its engine only where it has one', () => {
  const hub = componentReport(registry, 'hub', inspection, { active: release, previous: null });
  assert.equal(hub.url, 'http://127.0.0.1:38732/');
  assert.equal(hub.desired, 'running');
  assert.equal(hub.active, release);
  assert.equal(hub.routable, false, 'routable tells where the gateway sends, not only that it is healthy');
  for (const absent of ['engineReady', 'dependency', 'trialVerification']) assert.equal(absent in hub, false, absent);
  const trial = componentReport(registry, 'hub', { ...inspection, current: null }, none, 'pending');
  assert.equal(trial.trialVerification, 'pending');
  assert.equal(trial.desired, null);
  // The engine answered its last check and its process is gone since.
  const { dependency } = componentReport(registry, 'camera', inspection, none);
  assert.deepEqual(dependency, { id: 'go2rtc', port: 38736, version: null, processId: null, ready: false });
});

test('a support file takes only the named parts of a status', () => {
  const secret = 'not for a support file';
  const report = supportReport({
    webToken: secret,
    apps: [{ ...componentReport(registry, 'hub', inspection, { active: release, previous: null }), secret }],
    automaticBackup: { status: 'completed', folder: secret },
    restoreRecovery: { status: 'clear' },
    restoreResumeFailures: [],
    versionRecovery: { status: 'clear' },
    operationJournal: 'ready',
    eventJournal: { status: 'ready' },
    cluster: { mode: 'project', state: 'connected', lastSync: null, home: secret, origin: secret },
    lan: {
      enabled: true,
      listening: true,
      error: null,
      configError: null,
      origin: secret,
      listeners: [{ id: 'home', scope: 'lan', listening: true, error: null, address: secret, origin: secret }],
    },
  });
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.deepEqual(report.apps, [
    {
      id: 'hub',
      status: 'ready',
      desired: 'running',
      reason: null,
      readiness: true,
      liveness: true,
      version: '1.2.3',
      buildId: 'b'.repeat(32),
    },
  ]);
});

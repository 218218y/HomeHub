import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { aircareScheduleMinute } from '../../platform/cluster/aircare-schedules.mts';
import { reconcileDreame } from '../../platform/cluster/dreame-replica.mts';
import { dreameScope } from '../../platform/cluster/dreame-sync.mts';
import { localFingerprint } from '../../platform/cluster/local-change.mts';
import { parseHeads, scopes, SyncGate } from '../../platform/cluster/sync-gate.mts';
import { testWorkspace } from '../workspace.mjs';
import { randomBytes, randomUUID } from 'node:crypto';

const heads = (overrides = {}) => ({ ...Object.fromEntries(scopes.map(scope => [scope, `${scope}-1`])), ...overrides });

test('heads must name every scope as a short string', () => {
  assert.deepEqual(parseHeads(heads()), heads());
  assert.equal(parseHeads({ ...heads(), camera: 5 }), null);
  assert.equal(parseHeads({ ...heads(), camera: 'x'.repeat(200) }), null);
  const { camera, ...missing } = heads();
  assert.equal(parseHeads(missing), null);
  assert.equal(parseHeads(null), null);
});

test('without trusted heads every scope is due, which is the old polling behaviour', () => {
  const gate = new SyncGate();
  assert.equal(gate.due('camera'), true);
  gate.started('camera');
  assert.equal(gate.due('camera'), true, 'unknown heads never prove that nothing changed');
  gate.setTrust(1000);
  gate.observe(heads());
  assert.equal(gate.due('camera'), false);
  gate.forget();
  assert.equal(gate.due('camera'), true, 'a failed heads call returns to polling');
});

test('a changed head, a ring and a local change each make only their own scope due', () => {
  const wakes = [];
  const gate = new SyncGate();
  gate.onWake(() => wakes.push('wake'));
  gate.setTrust(60_000);
  assert.deepEqual(gate.observe(heads()), [], 'the first answer is only a baseline');
  for (const scope of scopes) gate.started(scope);
  assert.ok(scopes.every(scope => !gate.due(scope)));

  assert.deepEqual(gate.observe(heads({ camera: 'camera-2', aircare: 'aircare-2' })), ['camera', 'aircare']);
  assert.equal(wakes.length, 1);
  assert.deepEqual(scopes.filter(scope => gate.due(scope)), ['camera', 'aircare']);
  gate.started('camera');
  gate.started('aircare');
  assert.ok(scopes.every(scope => !gate.due(scope)));

  gate.ring('dreame-run');
  assert.deepEqual(scopes.filter(scope => gate.due(scope)), ['dreame-run']);
  gate.started('dreame-run');

  gate.local('climate', 'a');
  assert.equal(gate.due('climate'), false, 'the first fingerprint is a baseline');
  gate.local('climate', 'a');
  assert.equal(gate.due('climate'), false);
  gate.local('climate', 'b');
  assert.equal(gate.due('climate'), true);
});

test('a change that lands while a read is running stays due', () => {
  const gate = new SyncGate();
  gate.setTrust(60_000);
  gate.observe(heads());
  gate.started('camera');
  gate.ring('camera');
  assert.equal(gate.due('camera'), true);
  gate.started('camera');
  gate.ring('camera');
  gate.failed('camera');
  assert.equal(gate.due('camera'), true);
});

test('the safety interval re-reads a scope whose head never moved', async () => {
  const gate = new SyncGate();
  gate.setTrust(60_000);
  gate.observe(heads());
  gate.started('camera');
  assert.equal(gate.due('camera', 20), false);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(gate.due('camera', 20), true);
});

test('local fingerprints change with files and folder entries and not with reads', async t => {
  const root = await testWorkspace(t, 'local-change');
  const names = ['edits.json', 'requests'];
  const empty = await localFingerprint(root, names);
  assert.equal(await localFingerprint(root, names), empty);
  await fs.writeFile(join(root, 'edits.json'), '{}');
  const withEdits = await localFingerprint(root, names);
  assert.notEqual(withEdits, empty);
  await fs.mkdir(join(root, 'requests'));
  const withFolder = await localFingerprint(root, names);
  assert.notEqual(withFolder, withEdits);
  await fs.writeFile(join(root, 'requests', 'a.request.json'), '{}');
  const withRequest = await localFingerprint(root, names);
  assert.notEqual(withRequest, withFolder);
  await fs.rm(join(root, 'requests', 'a.request.json'));
  assert.equal(await localFingerprint(root, names), withFolder);
});

test('an AirCare schedule makes its own minute due and no other', async t => {
  const root = await testWorkspace(t, 'aircare-minute');
  assert.equal(await aircareScheduleMinute(root), false, 'nothing cached yet');
  const schedule = (minute, extra = {}) => ({ value: { device: 'abcdef12', model: 'zhimi.airp.mb5', name: 'Morning', minute,
    days: 127, power: true, enabled: true, ...extra }, revision: 1, last: null });
  // 2026-12-22 06:30:20 in Jerusalem (UTC+2).
  const now = Date.UTC(2026, 11, 22, 4, 30, 20);
  await fs.writeFile(join(root, 'aircare-schedule-cloud.json'), JSON.stringify({ items: {
    [randomUUID()]: schedule(6 * 60 + 30), [randomUUID()]: schedule(7 * 60, { enabled: false }), [randomUUID()]: { value: null, revision: 2, last: null } } }));
  assert.equal(await aircareScheduleMinute(root, now), true, 'the schedule minute');
  assert.equal(await aircareScheduleMinute(root, now - 60_000), false, 'the minute before');
  assert.equal(await aircareScheduleMinute(root, now - 60_000 + 58_000), true, 'a clock a few seconds behind');
  assert.equal(await aircareScheduleMinute(root, now + 60_000), false, 'the minute after');
  await fs.writeFile(join(root, 'aircare-schedule-cloud.json'), JSON.stringify({ items: { [randomUUID()]: schedule(7 * 60, { enabled: false }) } }));
  assert.equal(await aircareScheduleMinute(root, Date.UTC(2026, 11, 22, 5, 0, 5)), false, 'a disabled schedule never fires');
  await fs.writeFile(join(root, 'aircare-schedule-cloud.json'), 'not json');
  assert.equal(await aircareScheduleMinute(root, now), false);
});

test('a Dreame replica with an unchanged cloud head reuses its saved copy and still publishes local edits', async t => {
  const folder = await testWorkspace(t, 'dreame-quiet');
  const scope = dreameScope('production', randomUUID(), randomUUID(), '42');
  const key = randomBytes(32);
  let reads = 0;
  const cloud = {
    async readDreameShortcuts() { reads++; return { cursor: 0, head: 0, items: [] }; },
    async mutateDreameShortcut() { throw new Error('nothing to publish'); },
  };
  const local = { generation: 'ab'.repeat(16), async read() { return []; }, async replace() {} };
  await reconcileDreame(folder, scope, key, cloud, local, false);
  assert.equal(reads, 1);
  const current = await reconcileDreame(folder, scope, key, cloud, local, false, 'exclusions', true);
  assert.equal(reads, 1, 'no cloud read while the head is unchanged');
  assert.equal(current.cursor, 0);
  await fs.rm(join(folder, 'cloud.json'));
  await reconcileDreame(folder, scope, key, cloud, local, false, 'exclusions', true);
  assert.equal(reads, 2, 'without a saved copy the cloud is read anyway');
});

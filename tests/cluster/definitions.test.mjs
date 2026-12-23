import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { definitionMutation } from '../../platform/cluster/definition-contract.mts';
import { definitionsPreview, initialImportPreview } from '../../platform/cluster/definition-preview.mts';
import { DefinitionReplica } from '../../platform/cluster/definition-replica.mts';
import { reviewedInitialImport } from '../../platform/cluster/initial-import.mts';
import { testWorkspace } from '../workspace.mjs';

const device = randomUUID();
const profile = {
  id: randomUUID(),
  kind: 'profile',
  value: {
    name: 'אור ערב',
    action: { main_power: true, main_brightness: 23 },
    icon: 'moon',
    favorite: false,
  },
};
const schedule = {
  id: randomUUID(),
  kind: 'schedule',
  value: {
    name: 'חוצה חצות',
    devices: [device],
    cadence: 'range',
    days: [0, 5],
    time: '21:30',
    end: '01:00',
    at: null,
    profile: profile.id,
    action: null,
    enabled: true,
    pausedUntil: '2026-10-25T01:30:00',
    skipUtc: 1796578200.125,
  },
};

test('three nodes converge on changes while a broken graph or stale reply leaves the replica intact', async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'homehub-definition-replica-'));
  const binding = { home: randomUUID(), origin: 'http://127.0.0.1:54321', adapter: 'lighting' };
  const peers = Array.from(
    { length: 3 },
    (_, index) => new DefinitionReplica(join(folder, `${index}.sqlite`), { ...binding, nodeId: randomUUID() }),
  );
  t.after(async () => {
    for (const peer of peers) peer.close();
    await fs.rm(folder, { recursive: true, force: true });
  });
  const snapshot = {
    adapter: 'lighting',
    kind: 'snapshot',
    cursor: 1,
    items: [
      { ...schedule, revision: 1 },
      { ...profile, revision: 1 },
    ],
  };
  peers[0].apply(null, snapshot);
  peers[1].apply(null, snapshot);
  const removeProfile = { ...profile, revision: 4, value: null };
  const useDirectAction = {
    ...schedule,
    revision: 3,
    value: { ...schedule.value, profile: null, action: { main_power: true } },
  };
  const delta = { adapter: 'lighting', kind: 'delta', cursor: 4, items: [useDirectAction, removeProfile] };

  assert.throws(() => peers[0].apply(1, { ...delta, items: [removeProfile] }), /missing profile/);
  assert.equal(peers[0].cursor(), 1);
  assert.throws(() => peers[0].apply(1, { ...delta, cursor: 5 }), /revisions/);
  const actual = peers[0].apply(1, delta);
  assert.equal(actual.items.length, 1);
  assert.deepEqual(peers[1].apply(1, delta), actual);
  assert.throws(() => peers[0].apply(1, delta), /advanced/);
  assert.deepEqual(peers[2].apply(null, { ...snapshot, cursor: 4, items: [useDirectAction] }), actual);
  assert.throws(() => new DefinitionReplica(join(folder, '0.sqlite'), { ...binding, nodeId: randomUUID() }), /scope/);
});

test('lighting preview keeps legacy profile links, one-time UTC offsets and skip values and omits state', async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'homehub-definitions-source-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'lighting.sqlite');
  const source = new DatabaseSync(path);
  source.exec('CREATE TABLE records (kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id))');
  const add = source.prepare('INSERT INTO records VALUES (?,?,?)');
  const start = { name: 'אור', enabled: true, kind: 'once', at: '2026-10-25T01:30:00+02:00', paused_until: null };
  add.run('profiles', 'legacy-profile', JSON.stringify({ ...profile.value, updated: 9876543 }));
  add.run(
    'schedules',
    'legacy-linked',
    JSON.stringify({
      form: { ...start, profile: 'legacy-profile' },
      devices: ['0x23'],
      skip: 1796578200.125,
      cursor: 1234,
    }),
  );
  add.run(
    'schedules',
    'legacy-direct',
    JSON.stringify({
      form: { ...start, action: { main_power: true, ambient_power: null } },
      action: { main_power: true },
      devices: ['0x23'],
      skip: null,
      cursor: 4321,
    }),
  );
  source.close();
  const before = await fs.readFile(path);
  const items = definitionsPreview('lighting', path, { '0x23': device });
  const [planProfile, direct, linked] = items;
  assert.equal(planProfile.kind, 'profile');
  assert.equal(linked.value.profile, planProfile.id);
  assert.equal(linked.value.at, start.at);
  assert.equal(linked.value.skipUtc, 1796578200.125);
  assert.deepEqual(direct.value.action, { main_power: true });
  assert.deepEqual(linked.value.devices, [device]);
  assert.equal(JSON.stringify(items).includes('cursor'), false);
  assert.deepEqual(definitionsPreview('lighting', path, { '0x23': device }), items);
  assert.throws(() => definitionsPreview('lighting', path, {}), /no approved catalog binding/);
  assert.deepEqual(await fs.readFile(path), before);
});

test('climate preview maps group targets independently and retains overnight schedule fields', async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'homehub-definitions-source-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'climate.sqlite');
  const source = new DatabaseSync(path);
  const vendor = '112233445566';
  const otherVendor = '665544332211';
  const otherDevice = randomUUID();
  const scheduleId = randomUUID();
  source.exec(
    'CREATE TABLE schedules (id TEXT PRIMARY KEY,body TEXT); CREATE TABLE groups (id TEXT PRIMARY KEY,body TEXT)',
  );
  source.prepare('INSERT INTO groups VALUES (?,?)').run(
    randomUUID(),
    JSON.stringify({
      name: 'AC',
      actions: {
        [vendor]: { power: 1, temperature: 24 },
        [otherVendor]: { power: 0 },
      },
    }),
  );
  source.prepare('INSERT INTO schedules VALUES (?,?)').run(
    scheduleId,
    JSON.stringify({
      name: 'Range',
      devices: [vendor, vendor],
      kind: 'range',
      days: [4, 0, 4],
      time: '21:00:00',
      end: '00:30:00',
      action: { power: 1, mode: 2 },
      enabled: true,
      paused_until: null,
      skip: null,
      cursor: 1234,
    }),
  );
  source.close();
  const [group, rule] = definitionsPreview('climate', path, { [vendor]: device, [otherVendor]: otherDevice });
  assert.deepEqual(group.value.actions, { [device]: { power: 1, temperature: 24 }, [otherDevice]: { power: 0 } });
  assert.equal(rule.id, scheduleId);
  assert.equal(rule.value.end, '00:30');
  assert.deepEqual(rule.value.days, [0, 4]);
  assert.throws(
    () => definitionMutation({ adapter: 'lighting', mutationId: randomUUID(), expectedRevision: 1, changes: [group] }),
    /adapter/,
  );
});

test('initial preview binds one closed backup to the chosen home and checks the reviewed bytes', async t => {
  const folder = await testWorkspace(t, 'cluster-import-preview');
  const database = join(folder, 'lighting.sqlite');
  const previewFile = join(folder, 'review.json');
  const origin = 'http://127.0.0.1:54321';
  const home = randomUUID();
  const source = new DatabaseSync(database);
  source.exec('CREATE TABLE records (kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id))');
  const insert = source.prepare('INSERT INTO records VALUES (?,?,?)');
  insert.run('settings', 'device', JSON.stringify({ id: '0x23', ip: '192.168.0.23' }));
  insert.run('settings', 'name', JSON.stringify('אור בדיקה'));
  insert.run('profiles', 'legacy-profile', JSON.stringify(profile.value));
  insert.run(
    'schedules',
    'legacy-schedule',
    JSON.stringify({
      form: { name: 'ערב', enabled: true, kind: 'once', at: '2026-10-25T01:30:00+02:00', profile: 'legacy-profile' },
      devices: ['0x23'],
      cursor: 1234,
    }),
  );
  source.close();
  const before = await fs.readFile(database);
  const sources = { lighting: database, climate: null };
  const preview = await initialImportPreview(origin, home, sources);
  const same = await initialImportPreview(origin, home, sources);
  assert.deepEqual(same.devices, preview.devices);
  assert.deepEqual(same.lighting, preview.lighting);
  assert.deepEqual(preview.lighting[1].value.devices, [preview.devices[0].id]);
  const other = await initialImportPreview(origin, randomUUID(), sources);
  assert.notEqual(other.devices[0].id, preview.devices[0].id);
  const bytes = JSON.stringify(preview);
  assert.doesNotMatch(bytes, /192\.168|cursor/);
  await fs.writeFile(previewFile, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(await reviewedInitialImport(previewFile, digest, { origin, home }), preview);
  await assert.rejects(
    reviewedInitialImport(previewFile, digest, { origin, home: other.home }),
    /mismatched destination/,
  );
  await fs.appendFile(previewFile, '\n');
  await assert.rejects(reviewedInitialImport(previewFile, digest, { origin, home }), /changed after review/);
  await fs.writeFile(database + '-wal', '');
  await assert.rejects(initialImportPreview(origin, home, sources), /closed SQLite backup/);
  assert.deepEqual(await fs.readFile(database), before);
});

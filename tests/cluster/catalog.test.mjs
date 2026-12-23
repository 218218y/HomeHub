import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { catalogMutation, CatalogReplica, inventoryPreview } from '../../platform/cluster/catalog.mts';

const value = { adapter: 'climate', vendorRef: '010203040506', name: 'מעבדה', room: 'חדר' };
const binding = { origin: 'http://127.0.0.1:54321', home: randomUUID(), nodeId: randomUUID() };

test('three independent replicas converge after a missed delta, and an outdated response cannot regress them', async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'homehub-catalog-'));
  const devices = [randomUUID(), randomUUID()];
  const first = { id: devices[0], revision: 1, value };
  const second = {
    id: devices[1],
    revision: 2,
    value: { adapter: 'lighting', vendorRef: '0x123', name: 'Light', room: '' },
  };
  const replicas = Array.from(
    { length: 3 },
    (_, i) => new CatalogReplica(join(folder, `${i}.sqlite`), { ...binding, nodeId: randomUUID() }),
  );
  t.after(async () => {
    for (const replica of replicas) replica.close();
    await fs.rm(folder, { recursive: true, force: true });
  });
  const a = replicas[0];
  const b = replicas[1];
  const c = replicas[2];
  const snapshot = { kind: 'snapshot', cursor: 1, items: [first] };
  a.apply(null, snapshot);
  b.apply(null, snapshot);
  a.apply(1, { kind: 'delta', cursor: 2, items: [second] });
  assert.throws(() => a.apply(1, { kind: 'delta', cursor: 2, items: [second] }), /advanced/);
  const deleted = { ...first, revision: 3, value: null };
  const resultA = a.apply(2, { kind: 'delta', cursor: 3, items: [deleted] });
  assert.throws(() => b.apply(1, { kind: 'delta', cursor: 3, items: [deleted] }), /Gap/);
  assert.equal(b.cursor(), 1);
  assert.deepEqual(b.apply(1, { kind: 'delta', cursor: 3, items: [second, deleted] }), resultA);
  assert.deepEqual(c.apply(null, { kind: 'snapshot', cursor: 3, items: [second] }), resultA);
  assert.deepEqual(resultA.items, [second]);
  assert.throws(() => new CatalogReplica(join(folder, '0.sqlite'), binding), /does not match/);
});

test('a failed local write rolls back both the catalog and its cursor', async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'homehub-catalog-'));
  const path = join(folder, 'replica.sqlite');
  const replica = new CatalogReplica(path, binding);
  t.after(async () => {
    replica.close();
    await fs.rm(folder, { recursive: true, force: true });
  });
  const id = randomUUID();
  const first = { id, revision: 1, value };
  replica.apply(null, { kind: 'snapshot', cursor: 1, items: [first] });
  const injection = new DatabaseSync(path);
  injection.exec("CREATE TRIGGER injected_failure BEFORE UPDATE ON replica BEGIN SELECT RAISE(ABORT,'injected'); END");
  const page = { kind: 'delta', cursor: 2, items: [{ ...first, revision: 2, value: null }] };
  assert.throws(() => replica.apply(1, page), /injected/);
  assert.equal(replica.cursor(), 1);
  assert.deepEqual(JSON.parse(injection.prepare('SELECT document FROM devices').get().document), first);
  injection.exec('DROP TRIGGER injected_failure');
  injection.close();
  assert.deepEqual(replica.apply(1, page), { cursor: 2, items: [] });
});

test('read-only component previews project names and stable identities without endpoint or credential fields', async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'homehub-catalog-source-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const climatePath = join(folder, 'climate.sqlite');
  const climate = new DatabaseSync(climatePath);
  climate.exec('CREATE TABLE devices (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const climateInsert = climate.prepare('INSERT INTO devices VALUES (?,?)');
  climateInsert.run(
    value.vendorRef,
    JSON.stringify({ name: value.name, area: value.room, ip: '192.0.2.3', token: 'fixture' }),
  );
  climateInsert.run('112233445566', '{"hidden":true}');
  climate.close();
  const lightingPath = join(folder, 'lighting.sqlite');
  const lighting = new DatabaseSync(lightingPath);
  lighting.exec('CREATE TABLE records (kind TEXT, id TEXT, data TEXT, PRIMARY KEY(kind,id))');
  const lightingInsert = lighting.prepare('INSERT INTO records VALUES (?,?,?)');
  lightingInsert.run('settings', 'device', '{"id":"0x456","ip":"192.0.2.4"}');
  lightingInsert.run('settings', 'name', '"Lab Lamp"');
  lighting.close();
  const original = await fs.readFile(climatePath);
  assert.deepEqual(inventoryPreview('climate', climatePath), [value]);
  assert.deepEqual(await fs.readFile(climatePath), original);
  assert.deepEqual(inventoryPreview('lighting', lightingPath), [
    { adapter: 'lighting', vendorRef: '0x456', name: 'Lab Lamp', room: '' },
  ]);
  assert.throws(
    () =>
      catalogMutation({
        mutationId: randomUUID(),
        id: randomUUID(),
        expectedRevision: 0,
        value: { ...value, token: 'fixture' },
      }),
    /Invalid/,
  );
  assert.throws(() => inventoryPreview('lighting', join(folder, 'missing.sqlite')));
});

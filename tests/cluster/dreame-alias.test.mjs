import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncDreameAliases } from '../../platform/cluster/dreame-alias-replica.mts';

test('Dreame shortcut aliases converge independently with tombstones, conflicts and lost receipts', async t => {
  const homes = await Promise.all([1, 2, 3].map(() => mkdtemp(join(tmpdir(), 'hh-alias-'))));
  t.after(() => Promise.all(homes.map(dir => rm(dir, { recursive: true, force: true }))));
  const [a, b, c] = homes;
  const device = randomUUID(),
    other = randomUUID(),
    home = randomUUID();
  const origin = 'https://project.supabase.co',
    scope = JSON.stringify([origin, home]);
  const records = {};
  const api = actor => ({
    home,
    origin,
    lose: false,
    async dreameAliases() {
      return Object.fromEntries(
        Object.entries(records).map(([key, items]) => [
          key,
          Object.fromEntries(Object.entries(items).map(([id, { value, revision }]) => [id, { value, revision }])),
        ]),
      );
    },
    async changeDreameAlias(robot, id, value, expected, mutation, prior) {
      const rows = (records[robot] ??= {});
      let current = rows[id],
        conflict = false;
      if (current?.actor === actor && current.mutation === mutation)
        conflict = JSON.stringify(current.value) !== JSON.stringify(value);
      else if ((current?.revision ?? 0) === expected || (current?.actor === actor && current.mutation === prior)) {
        current = rows[id] = { value, revision: (current?.revision ?? 0) + 1, actor, mutation };
      } else conflict = true;
      if (this.lose) {
        this.lose = false;
        throw new Error('lost reply');
      }
      return { conflict, row: current && { value: current.value, revision: current.revision } };
    },
  });
  const [first, second, third] = [api('a'), api('b'), api('c')];
  const value = (id, alias) => ({ id, name: 'Robot shortcut', alias, marks: [{ mode: 'mop', passes: 2 }] });
  const projection = (dir, robot = device) =>
    readFile(join(dir, 'shortcut-alias-sync', robot + '.cloud.json'), 'utf8').then(JSON.parse);
  const edit = async (dir, id, val, baseRevision, priorEdit = null, robot = device) => {
    const folder = join(dir, 'shortcut-alias-sync');
    await mkdir(folder, { recursive: true });
    const file = join(folder, robot + '.edits.json');
    const all = await readFile(file, 'utf8').then(JSON.parse, () => ({}));
    const editId = randomUUID();
    all[id] = { value: val, editId, editScope: scope, baseRevision, priorEdit };
    await writeFile(file, JSON.stringify(all));
    return editId;
  };
  await mkdir(join(a, 'shortcut-aliases'));
  await writeFile(join(a, 'shortcut-aliases', device + '.json'), JSON.stringify([value(32, 'Table')]));
  await syncDreameAliases(a, first);
  await syncDreameAliases(b, second);
  await syncDreameAliases(c, third);
  assert.equal((await projection(c)).items[32].value.alias, 'Table');
  await edit(b, 32, value(32, 'Kitchen'), 1);
  await syncDreameAliases(b, second);
  const stale = await edit(a, 32, value(32, 'Stale'), 1);
  await edit(a, 33, value(33, 'Hall'), 0);
  await syncDreameAliases(a, first);
  assert.deepEqual((await projection(a)).processed[32], { editId: stale, conflict: true });
  assert.equal((await projection(a)).items[33].value.alias, 'Hall');
  const remove = await edit(b, 32, null, 2);
  second.lose = true;
  await assert.rejects(syncDreameAliases(b, second), /lost reply/);
  await syncDreameAliases(b, second);
  assert.deepEqual((await projection(b)).processed[32], { editId: remove, conflict: false });
  await edit(c, 32, value(32, 'Other robot'), 0, null, other);
  await syncDreameAliases(c, third);
  await syncDreameAliases(a, first);
  assert.equal((await projection(a)).items[32].value, null);
  assert.equal((await projection(a)).items[32].revision, 3);
  assert.equal((await projection(a, other)).items[32].value.alias, 'Other robot');
});

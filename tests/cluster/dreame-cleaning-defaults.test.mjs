import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { syncDreameCleaningDefaults } from '../../platform/cluster/dreame-cleaning-defaults.mts';

test('Dreame cleaning defaults converge per robot and preserve conflicts and home boundaries', async t => {
  const first = await mkdtemp(join(tmpdir(), 'homehub-cleaning-defaults-'));
  const second = await mkdtemp(join(tmpdir(), 'homehub-cleaning-defaults-'));
  t.after(() => Promise.all([first, second].map(path => rm(path, { recursive: true, force: true }))));
  const origin = 'https://project.supabase.co';
  const home = randomUUID();
  const [l20, x40] = [randomUUID(), randomUUID()];
  const value = { mode: 'sweepThenMop', passes: 1, sweepPasses: 1, mopPasses: 2, separate: true };
  const items = {};
  let mutations = 0;
  const api = {
    origin,
    home,
    dreameCleaningDefaults: async () => items,
    async changeDreameCleaningDefaults(id, value, expected) {
      mutations++;
      const revision = items[id]?.revision ?? 0;
      if (expected !== revision) return { conflict: true, row: items[id] };
      items[id] = { value, revision: revision + 1 };
      return { conflict: false, row: items[id] };
    },
  };
  const projection = path => readFile(join(path, 'cleaning-defaults-cloud.json'), 'utf8').then(JSON.parse);
  const edit = (id, revision, value, editScope = JSON.stringify([origin, home])) => ({
    [id]: { value, editId: randomUUID(), editScope, baseRevision: revision, priorEdit: null },
  });
  const put = (path, changes) => writeFile(join(path, 'cleaning-defaults.json'), JSON.stringify(changes));
  await put(first, edit(l20, 0, value, null));
  await syncDreameCleaningDefaults(first, api);
  await syncDreameCleaningDefaults(second, api);
  assert.deepEqual((await projection(second)).items[l20], { value, revision: 1 });
  const competing = edit(l20, 1, { ...value, mopPasses: 3 });
  await put(second, { ...competing, ...edit(x40, 0, { ...value, mode: 'mop' }) });
  await syncDreameCleaningDefaults(second, api);
  await put(first, edit(l20, 1, { ...value, mopPasses: 1 }));
  await syncDreameCleaningDefaults(first, api);
  const result = await projection(first);
  assert.equal(result.processed[l20].conflict, true);
  assert.equal(result.items[l20].value.mopPasses, 3);
  assert.equal(result.items[x40].value.mode, 'mop');
  await syncDreameCleaningDefaults(first, api);
  assert.equal(mutations, 4);
  await put(first, edit(l20, 2, value));
  await syncDreameCleaningDefaults(first, { ...api, home: randomUUID() });
  assert.equal(mutations, 4);
});

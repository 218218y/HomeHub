import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncClimateTimers } from '../../platform/cluster/climate-timers-replica.mts';

const unit = 'timer:0123456789ab';

test('a climate timer goes to the cloud once and comes back with its receipt and this computer’s turn', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-climate-timers-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const [origin, home, editId] = ['https://project.supabase.co', randomUUID(), randomUUID()];
  const scope = JSON.stringify([origin, home]);
  const items = { shortcuts: { value: { minutes: [30, 45] }, revision: 2 } };
  let changes = 0;
  const api = {
    origin,
    home,
    climateTimers: async () => items,
    async changeClimateTimer(key, value, expected, mutation, previous) {
      changes++;
      assert.deepEqual([key, expected, mutation, previous], [unit, 0, editId, null]);
      items[key] = { value, revision: 1 };
      return { conflict: false, row: items[key] };
    },
  };
  const value = { offAt: 1_798_650_000, canceled: false };
  const edit = edits => writeFile(join(folder, 'climate-timers-edits.json'), JSON.stringify(edits));
  const projection = async () => JSON.parse(await readFile(join(folder, 'climate-timers-cloud.json'), 'utf8'));
  const change = { value, editId, editScope: scope, baseRevision: 0, priorEdit: null };

  await edit({ [unit]: { ...change, editScope: 'another home' } });
  await syncClimateTimers(folder, api, 1);
  assert.equal(changes, 0);
  await edit({ [unit]: change });
  assert.equal(await syncClimateTimers(folder, api, 1), true);
  await syncClimateTimers(folder, api, 1);
  assert.equal(changes, 1);
  const { readAt, ...written } = await projection();
  assert.ok(Date.now() - readAt < 5000);
  assert.deepEqual(written, {
    scope,
    items: { shortcuts: items.shortcuts, [unit]: { value, revision: 1 } },
    processed: { [unit]: { editId, conflict: false } },
    rank: 1,
  });

  for (const [key, invalid] of [
    [unit, { offAt: 5, canceled: false }],
    [unit, { offAt: null }],
    ['auto-off:0123456789ab', { minutes: 1441 }],
    ['shortcuts', { minutes: [0] }],
    ['timer:elsewhere', null],
  ]) {
    items[key] = { value: invalid, revision: 1 };
    await assert.rejects(syncClimateTimers(folder, api, 1), key);
    delete items[key];
  }
});

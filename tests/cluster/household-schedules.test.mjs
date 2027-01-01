import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { householdScheduleRequests, syncHouseholdSchedules } from '../../platform/cluster/household-schedules.mts';

test('household schedule edit receipts and occurrence permits are scoped to the paired home', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-household-schedules-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const home = randomUUID(),
    origin = 'https://project.supabase.co',
    id = randomUUID(),
    editId = randomUUID();
  const scope = JSON.stringify([origin, home]);
  const value = { name: 'Example', devices: ['0x1234'], action: { main_power: false }, enabled: false };
  const rows = {};
  let edits = 0,
    claims = 0,
    finishes = 0;
  const permit = randomUUID();
  const api = {
    home,
    origin,
    async householdSchedules() {
      return { revision: edits, items: rows };
    },
    async changeHouseholdSchedule(adapter, key, data, expected, mutation) {
      assert.equal(adapter, 'lighting');
      assert.equal(key, id);
      assert.equal(expected, 0);
      assert.equal(mutation, editId);
      rows[key] = { value: data, revision: ++edits };
      return { conflict: false, row: rows[key] };
    },
    async claimHouseholdSchedule(adapter, device, revision, stamp, action) {
      assert.equal(adapter, 'lighting');
      assert.equal(device, '0x1234');
      assert.equal(revision, 1);
      assert.deepEqual(action, { main_power: false });
      claims++;
      return { permit, remainingMs: 1000 };
    },
    async finishHouseholdSchedule(id, outcome) {
      assert.equal(id, permit);
      assert.equal(outcome, 'unreachable');
      finishes++;
    },
  };
  await writeFile(
    join(folder, 'household-schedules-edits.json'),
    JSON.stringify({ [id]: { value, editId, editScope: scope, baseRevision: 0, priorEdit: null } }),
  );
  await syncHouseholdSchedules(folder, 'lighting', api);
  await syncHouseholdSchedules(folder, 'lighting', api);
  const projected = JSON.parse(await readFile(join(folder, 'household-schedules-cloud.json'), 'utf8'));
  assert.equal(edits, 1);
  assert.deepEqual(projected.items[id], { value, revision: 1 });
  assert.deepEqual(projected.processed[id], { editId, conflict: false });
  const requests = join(folder, 'household-schedule-requests');
  await mkdir(requests);
  const request = randomUUID();
  const body = {
    device: '0x1234',
    revision: 1,
    stamp: Date.now() / 1000,
    action: { main_power: false },
    expires: Date.now() / 1000 + 7,
    scope,
  };
  await writeFile(join(requests, request + '.request.json'), JSON.stringify(body));
  await writeFile(join(requests, randomUUID() + '.request.json'), JSON.stringify({ ...body, scope: 'other-home' }));
  await householdScheduleRequests(folder, 'lighting', api);
  await householdScheduleRequests(folder, 'lighting', api);
  assert.equal(claims, 1);
  assert.equal(JSON.parse(await readFile(join(requests, request + '.reply.json'), 'utf8')).permit, permit);
  await writeFile(join(requests, permit + '.finish.json'), JSON.stringify({ outcome: 'unreachable' }));
  await householdScheduleRequests(folder, 'lighting', api);
  assert.equal(finishes, 1);
});

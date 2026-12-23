import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncDreameDefaultDevice } from '../../platform/cluster/dreame-default-device-replica.mts';

// The cluster RPC as migration 20261220090000 defines it, for one home.
function cluster() {
  let row = null;
  return (actor, origin = 'https://project.supabase.co') => ({
    origin,
    home: 'b9a6f1d2-58c4-4c39-9d43-0b8f6f2b6c11',
    calls: 0,
    loseReply: false,
    async dreameDefaultDevice() {
      return row && { device: row.device, revision: row.revision };
    },
    async changeDreameDefaultDevice(device, expected, mutation, previous) {
      this.calls++;
      let conflict;
      if (row && row.mutation === mutation && row.actor === actor) conflict = row.device !== device;
      else if ((row?.revision ?? 0) === expected || (row && row.actor === actor && row.mutation === previous)) {
        row = { device, revision: (row?.revision ?? 0) + 1, actor, mutation };
        conflict = false;
      } else conflict = true;
      if (this.loseReply) {
        this.loseReply = false;
        throw new Error('The reply was lost after the change committed');
      }
      return { conflict, row: row && { device: row.device, revision: row.revision } };
    },
  });
}

const readJson = path => readFile(path, 'utf8').then(JSON.parse, () => null);
const projection = dir => readJson(join(dir, 'default-device-cloud.json'));

// What the engine writes when a robot is chosen (default_device.rs, save).
async function choose(dir, device) {
  const local = await readJson(join(dir, 'default-device.json'));
  const cloud = await projection(dir);
  const pending =
    local &&
    (local.editScope === null || local.editScope === cloud?.scope) &&
    cloud?.processed?.editId !== local.editId;
  const editId = randomUUID();
  await writeFile(
    join(dir, 'default-device.json'),
    JSON.stringify({
      device,
      editId,
      editScope: cloud?.scope ?? null,
      baseRevision: cloud?.value?.revision ?? 0,
      priorEdit: pending ? local.editId : null,
    }),
  );
  return editId;
}

test('the home default robot converges across computers with offline choices, conflicts and lost receipts', async t => {
  const a = await mkdtemp(join(tmpdir(), 'homehub-dreame-default-'));
  const b = await mkdtemp(join(tmpdir(), 'homehub-dreame-default-'));
  t.after(() => Promise.all([a, b].map(dir => rm(dir, { recursive: true, force: true }))));
  const home = cluster();
  const first = home(randomUUID());
  const second = home(randomUUID());
  const scope = JSON.stringify([first.origin, first.home]);
  const [l20, x40, other] = [randomUUID(), randomUUID(), randomUUID()];

  // A choice made before this computer joined the cluster is published once it can be.
  const offline = await choose(a, l20);
  await syncDreameDefaultDevice(a, first);
  assert.deepEqual(await projection(a), {
    format: 1,
    scope,
    value: { device: l20, revision: 1 },
    processed: { editId: offline, conflict: false },
  });
  await syncDreameDefaultDevice(b, second);
  assert.deepEqual(await projection(b), { format: 1, scope, value: { device: l20, revision: 1 }, processed: null });

  // A processed choice is not sent again.
  const calls = first.calls;
  await syncDreameDefaultDevice(a, first);
  assert.equal(first.calls, calls);

  // The second computer changes the default; a stale choice on the first loses and says so.
  await choose(b, x40);
  await syncDreameDefaultDevice(b, second);
  const stale = await choose(a, other);
  assert.equal((await readJson(join(a, 'default-device.json'))).baseRevision, 1);
  await syncDreameDefaultDevice(a, first);
  assert.deepEqual(await projection(a), {
    format: 1,
    scope,
    value: { device: x40, revision: 2 },
    processed: { editId: stale, conflict: true },
  });

  // A cleared default whose receipt was lost is replaced by the next choice from the same computer.
  await choose(a, null);
  first.loseReply = true;
  await assert.rejects(syncDreameDefaultDevice(a, first), /reply was lost/);
  const next = await choose(a, other);
  const local = await readJson(join(a, 'default-device.json'));
  assert.equal(local.baseRevision, 2);
  assert.ok(local.priorEdit);
  await syncDreameDefaultDevice(a, first);
  assert.deepEqual(await projection(a), {
    format: 1,
    scope,
    value: { device: other, revision: 4 },
    processed: { editId: next, conflict: false },
  });
  await syncDreameDefaultDevice(b, second);
  assert.deepEqual((await projection(b)).value, { device: other, revision: 4 });

  // A choice made against another cluster is never published to this one.
  const moved = home(randomUUID(), 'https://another.supabase.co');
  await choose(b, l20);
  await syncDreameDefaultDevice(b, moved);
  assert.equal(moved.calls, 0);
  assert.deepEqual(await projection(b), {
    format: 1,
    scope: JSON.stringify([moved.origin, moved.home]),
    value: { device: other, revision: 4 },
    processed: null,
  });

  // The engine ignores a choice it cannot read, and so does the replica; the projection still updates.
  await writeFile(join(b, 'default-device.json'), '{');
  await syncDreameDefaultDevice(b, second);
  assert.equal(second.calls, 1);
  assert.deepEqual(await projection(b), { format: 1, scope, value: { device: other, revision: 4 }, processed: null });
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncCameraAngles } from '../../platform/cluster/camera-angles-replica.mts';

test('the saved angles of a camera go to the cloud once and come back with their receipt', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-camera-angles-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const camera = 'device-' + 'a'.repeat(24);
  const gate = { id: 'b'.repeat(24), name: 'שער', angle: 38, elevation: 47.5 };
  const editId = randomUUID();
  const items = {};
  const sent = [];
  const api = {
    origin: 'https://project.supabase.co',
    home: randomUUID(),
    cameraAngles: async () => structuredClone(items),
    async changeCameraAngles(id, angles, ...rest) {
      sent.push(rest);
      items[id] = { angles, revision: 1 };
      return { conflict: false, row: items[id] };
    },
  };
  const edit = change =>
    writeFile(
      join(folder, 'camera-angles.json'),
      JSON.stringify({
        [camera]: { angles: [gate], editId, editScope: null, baseRevision: 0, priorEdit: null, ...change },
      }),
    );
  await edit({ editScope: 'another home' });
  await syncCameraAngles(folder, api);
  assert.deepEqual(sent, []);
  await edit({});
  assert.equal(await syncCameraAngles(folder, api), true);
  await syncCameraAngles(folder, api);
  assert.deepEqual(sent, [[0, editId, null]]);
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'camera-angles-cloud.json'), 'utf8')), {
    format: 1,
    scope: JSON.stringify([api.origin, api.home]),
    items: { [camera]: { angles: [gate], revision: 1 } },
    processed: { [camera]: { editId, conflict: false } },
  });
  for (const wrong of [{ angle: 101 }, { id: 'x' }, { name: '' }]) {
    items[camera] = { angles: [{ ...gate, ...wrong }], revision: 2 };
    await assert.rejects(syncCameraAngles(folder, api), /Invalid camera angle/);
  }
});

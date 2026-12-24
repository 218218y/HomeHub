import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { cameraPresentation, saveCameraPresentation } from '../../apps/camera/camera-presentation.mts';
import { syncCameraPresentation } from '../../platform/cluster/camera-presentation-replica.mts';

test('camera aliases and rooms converge with offline edits, conflicts and cleared labels', async t => {
  const a = await mkdtemp(join(tmpdir(), 'homehub-camera-labels-'));
  const b = await mkdtemp(join(tmpdir(), 'homehub-camera-labels-'));
  t.after(() => Promise.all([a, b].map(directory => rm(directory, { recursive: true, force: true }))));
  const id = 'device-' + 'a'.repeat(24);
  const shared = {};
  const mutations = {};
  const api = {
    origin: 'https://project.supabase.co',
    home: 'fake-home',
    async cameraPresentation() {
      return structuredClone(shared);
    },
    async changeCameraPresentation(id, value, expected, mutation, previous) {
      const row = shared[id] ?? null;
      if (row && mutations[id] === mutation) return { row, conflict: false };
      if ((row?.revision ?? 0) !== expected && (!previous || mutations[id] !== previous))
        return { row, conflict: true };
      shared[id] = { ...value, revision: expected + 1 };
      mutations[id] = mutation;
      return { row: shared[id], conflict: false };
    },
  };
  const location = path => pathToFileURL(path + sep);
  const read = async path => (await cameraPresentation(location(path))).labels.get(id);
  const edit = (path, alias, room, expected) => saveCameraPresentation(id, { alias, room, expected }, location(path));
  await writeFile(join(a, 'camera-presentation.json'), JSON.stringify({ [id]: { alias: 'שער', room: 'חצר' } }));
  await syncCameraPresentation(a, api);
  await syncCameraPresentation(b, api);
  assert.deepEqual(await read(b), { alias: 'שער', room: 'חצר' });
  await edit(b, 'דלת', 'כניסה');
  await syncCameraPresentation(b, api);
  await edit(a, 'מצלמה', 'חצר');
  await syncCameraPresentation(a, api);
  assert.deepEqual(await read(a), { alias: 'דלת', room: 'כניסה' });
  assert.equal((await cameraPresentation(location(a))).issue, 'presentationConflict');
  await assert.rejects(edit(a, 'Old editor', '', { alias: 'שער', room: 'חצר' }), { code: 'presentationConflict' });
  await edit(a, '', '', { alias: 'דלת', room: 'כניסה' });
  assert.deepEqual(await read(a), { alias: '', room: '' });
  await syncCameraPresentation(a, api);
  await syncCameraPresentation(b, api);
  assert.deepEqual(await read(b), { alias: '', room: '' });
  assert.equal(shared[id].revision, 3);
});

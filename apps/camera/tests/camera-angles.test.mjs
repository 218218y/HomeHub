import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { cameraAngles } from '../camera-angles.mts';

const camera = 'device-' + 'a'.repeat(24);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
const other = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]).toString('base64');
const signal = new AbortController().signal;

async function store(t, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'camera-angles-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const pictures = join(folder, 'pictures');
  const angles = cameraAngles({ pictures, location: pathToFileURL(folder + sep), ...options });
  return { folder, pictures: () => readdir(join(pictures, camera)).catch(() => []), angles };
}

test('HomeHub keeps the angles and pictures of a camera that has no list of its own', async t => {
  const target = { model: 'chuangmi.camera.046c04' };
  const { folder, pictures, angles } = await store(t, { runTool: () => assert.fail('the camera has no list') });
  const change = request => angles.change(target, camera, request, signal);
  assert.deepEqual(await angles.list(target, camera, signal), { angles: [] });
  const added = await change({ action: 'add', name: 'שער', angle: 38, elevation: 47.5, picture: jpeg });
  const [gate] = added.angles;
  assert.match(gate.id, /^[a-f0-9]{24}$/);
  assert.deepEqual({ ...gate, id: 0, picture: 0 }, { id: 0, name: 'שער', angle: 38, elevation: 47.5, picture: 0 });
  assert.equal((await angles.picture(camera, gate.id)).toString('base64'), jpeg);
  assert.equal((await change({ action: 'rename', id: gate.id, name: 'כניסה' })).angles[0].name, 'כניסה');
  await change({ action: 'picture', id: gate.id, picture: other });
  assert.equal((await angles.picture(camera, gate.id)).toString('base64'), other);

  const place = { angle: 1, elevation: 2 };
  for (const [request, code] of [
    [undefined, 'cameraAnglesChanged'],
    [{ action: 'add', name: 'כניסה', ...place }, 'angleNameTaken'],
    [{ action: 'add', name: ' רווח', ...place }, 'invalidRequest'],
    [{ action: 'add', name: 'א'.repeat(25), ...place }, 'invalidRequest'],
    [{ action: 'add', name: 'רחוק', angle: 101, elevation: 2 }, 'invalidRequest'],
    [{ action: 'rename', id: 'b'.repeat(24), name: 'אחר' }, 'cameraAnglesChanged'],
    [{ action: 'picture', id: gate.id, picture: Buffer.from('<svg>').toString('base64') }, 'invalidRequest'],
    [{ action: 'else', id: gate.id }, 'invalidRequest'],
  ])
    await assert.rejects(change(request), { message: code });
  // The first edit that the cloud has not seen is named by the next one, so that both are taken as one line of edits.
  const [first, second] = [
    JSON.parse(await readFile(join(folder, 'camera-angles.json'), 'utf8'))[camera],
    (await change({ action: 'add', name: 'חניה', ...place })) &&
      JSON.parse(await readFile(join(folder, 'camera-angles.json'), 'utf8'))[camera],
  ];
  assert.equal(second.priorEdit, first.editId);
  assert.deepEqual([second.baseRevision, second.editScope], [0, null]);

  assert.equal((await change({ action: 'remove', id: gate.id })).angles.length, 1);
  assert.deepEqual(await pictures(), []);
  await assert.rejects(angles.picture(camera, gate.id), { message: 'angleMissing' });
});

test('the angles of the other computers are shown, except while an edit made here still waits', async t => {
  const target = { model: 'mxiang.camera.moc006' };
  const { folder, angles } = await store(t);
  const id = 'c'.repeat(24);
  const cloud = (name, processed = {}) =>
    writeFile(
      join(folder, 'camera-angles-cloud.json'),
      JSON.stringify({
        format: 1,
        scope: 'home',
        items: { [camera]: { angles: [{ id, name, angle: 5, elevation: 6 }], revision: 3 } },
        processed,
      }),
    );
  const names = async () => (await angles.list(target, camera, signal)).angles.map(({ name }) => name);
  await cloud('סלון');
  assert.deepEqual(await names(), ['סלון']);
  await angles.change(target, camera, { action: 'rename', id, name: 'חלון' }, signal);
  assert.deepEqual(await names(), ['חלון']);
  const { editId, baseRevision, editScope } = JSON.parse(await readFile(join(folder, 'camera-angles.json'), 'utf8'))[
    camera
  ];
  assert.deepEqual([baseRevision, editScope], [3, 'home']);
  await cloud('מהמחשב השני', { [camera]: { editId, conflict: true } });
  assert.deepEqual(await names(), ['מהמחשב השני']);
  await writeFile(join(folder, 'camera-angles.json'), '{');
  await assert.rejects(names());
});

test('a camera with a list of its own is read once in a while, and written only as it was shown', async t => {
  const target = { model: 'mxiang.camera.c301' };
  let positions = [
    { index: 1, name: 'שער', angle: 46.51, elevation: 62.01 },
    { index: 2, name: '', angle: 65.98, elevation: 61.87 },
  ];
  let time = 0;
  let refuse;
  const asked = [];
  const { pictures, angles } = await store(t, {
    now: () => time,
    async runTool(_, operation, { position }) {
      asked.push([operation, position]);
      if (refuse) throw refuse;
      if (position?.action === 'rename') positions = [{ ...positions[0], name: position.name }, positions[1]];
      if (position?.action === 'remove') positions = positions.filter(({ index }) => index !== position.index);
      return Buffer.from(JSON.stringify({ positions, revision: 'r' + asked.length }));
    },
  });
  const change = request => angles.change(target, camera, request, signal);
  const [gate, unnamed] = (await angles.list(target, camera, signal)).angles;
  assert.equal(unnamed.name, 'ללא שם');
  await change({ action: 'picture', id: gate.id, picture: jpeg });
  assert.equal(asked.length, 1, 'the list is remembered');
  const renamed = (await change({ action: 'rename', id: gate.id, name: 'כניסה' })).angles[0];
  assert.deepEqual(asked.at(-1), ['cameraPositions', { action: 'rename', index: 1, name: 'כניסה', revision: 'r1' }]);
  assert.deepEqual([renamed.id, renamed.name], [gate.id, 'כניסה']);
  assert.ok(renamed.picture, 'a new name keeps the picture');
  await change({ action: 'remove', id: gate.id });
  assert.deepEqual(asked.at(-1)[1], { action: 'remove', index: 1, revision: 'r2' });
  assert.deepEqual(await pictures(), []);
  refuse = new Error('cameraAnglesChanged');
  await assert.rejects(change({ action: 'remove', id: unnamed.id }), refuse);
  refuse = undefined;
  const reads = asked.length;
  await angles.list(target, camera, signal);
  assert.equal(asked.length, reads + 1, 'a refused change reads the list again');
  time = 6 * 60 * 1000;
  await angles.list(target, camera, signal);
  assert.equal(asked.length, reads + 2);
});

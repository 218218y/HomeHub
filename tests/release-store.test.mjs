import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';

test('a different valid manifest copied under the same build ID cannot occupy the installed slot', async t => {
  const root = await testWorkspace(t, 'maintenance');
  process.env.HOMEHUB_INSTALL = join(root, 'install');
  process.env.HOMEHUB_DATA = join(root, 'data');
  const { seal } = await import('../platform/integrity.mjs');
  const { copyRelease } = await import('../platform/release-store.mjs');
  const { codeDir } = await import('../platform/paths.mjs');
  const source = join(root, 'source');
  await fs.mkdir(source);
  await fs.writeFile(join(source, 'server.mjs'), 'original verified content');
  const record = { id: 'hub', buildId: 'a'.repeat(32), apiVersion: 1, version: '1.0.0' };
  await seal(source, record);
  const copy = fs.cp.bind(fs);
  const changingSource = t.mock.method(fs, 'cp', async (from, to, options) => {
    await copy(from, to, options);
    await fs.writeFile(join(to, 'server.mjs'), 'changed content');
    await seal(to, record);
  });
  const destination = codeDir('hub', record.buildId);
  await assert.rejects(copyRelease('hub', source), /changed while being copied/);
  await assert.rejects(fs.access(destination), { code: 'ENOENT' });
  changingSource.mock.restore();
  assert.equal((await copyRelease('hub', source)).buildId, record.buildId);
  assert.equal(await fs.readFile(join(destination, 'server.mjs'), 'utf8'), 'original verified content');
});

const releaseIdentity = { id: 'hub', buildId: 'b'.repeat(32), apiVersion: 1, version: '1.0.0' };

test('release sealing preserves every legal filename including prototype property names', async t => {
  const root = await testWorkspace(t, 'integrity-keys');
  const { seal, release } = await import('../platform/integrity.mjs');
  await fs.writeFile(join(root, '__proto__'), 'payload');
  await fs.writeFile(join(root, 'constructor'), 'another payload');
  await seal(root, releaseIdentity);
  const record = await release(root, 'hub');
  assert.equal(Object.keys(record.files).length, 2);
  assert.ok(Object.hasOwn(record.files, '__proto__'));
});

test('release verification rejects array hash tables even when all bytes match', async t => {
  const root = await testWorkspace(t, 'integrity-array');
  const { sha256, release } = await import('../platform/integrity.mjs');
  const path = join(root, '0');
  await fs.writeFile(path, 'payload');
  await fs.writeFile(join(root, 'release.json'), JSON.stringify({ ...releaseIdentity, files: [await sha256(path)] }));
  await assert.rejects(release(root, 'hub'), /Invalid manifest/);
});

test('release sealing rejects a manifest case alias before writing any manifest', async t => {
  const root = await testWorkspace(t, 'integrity-alias');
  const { seal } = await import('../platform/integrity.mjs');
  await fs.writeFile(join(root, 'Release.json'), 'existing content');
  await assert.rejects(seal(root, releaseIdentity), /manifest path/i);
  assert.equal(await fs.readFile(join(root, 'Release.json'), 'utf8'), 'existing content');
});

test('sealed storage rejects linked roots and reserved metadata directories', async t => {
  const root = await testWorkspace(t, 'integrity-root');
  const { seal } = await import('../platform/integrity.mjs');
  const actual = join(root, 'actual');
  const link = join(root, 'linked');
  await fs.mkdir(actual);
  await fs.symlink(actual, link, 'junction');
  await assert.rejects(seal(link, releaseIdentity), /Invalid package directory/);
  await assert.rejects(fs.access(join(actual, 'release.json')), { code: 'ENOENT' });
  await fs.mkdir(join(actual, 'release.json.p7s'));
  await assert.rejects(seal(actual, releaseIdentity), /Invalid manifest path/);
  await assert.rejects(fs.access(join(actual, 'release.json')), { code: 'ENOENT' });
});

test('portable storage paths preserve Unicode and reject Windows aliases and illegal segments', async () => {
  const { storageParts, uniqueStorageName } = await import('../platform/storage-paths.mts');
  assert.deepEqual(storageParts('נתוני הבית/מצלמה 1.json'), ['נתוני הבית', 'מצלמה 1.json']);
  for (const path of [
    '../outside',
    'a/./b',
    '/absolute',
    'a//b',
    'a\\b',
    'file:stream',
    'a/CON.txt',
    'nul',
    'COM¹.log',
    'LPT9',
    'CONIN$',
    'trailing.',
    'trailing ',
    'x'.repeat(256),
  ]) {
    assert.throws(() => storageParts(path), /Invalid storage path/, path);
  }
  const names = new Set();
  uniqueStorageName(names, 'Camera');
  assert.throws(() => uniqueStorageName(names, 'camera'), /Conflicting storage paths/);
});

test('sealing detects changed payload during manifest publication before reporting success', async t => {
  const root = await testWorkspace(t, 'integrity-readback');
  const { seal } = await import('../platform/integrity.mjs');
  const payload = join(root, 'payload.txt');
  await fs.writeFile(payload, 'original');
  const rename = fs.rename.bind(fs);
  let changed = false;
  t.mock.method(fs, 'rename', async (source, target) => {
    await rename(source, target);
    if (target === join(root, 'release.json')) {
      changed = true;
      await fs.writeFile(payload, 'changed after the manifest was written');
    }
  });
  await assert.rejects(seal(root, releaseIdentity), /Package SHA256 verification failed/);
  assert.ok(changed);
});

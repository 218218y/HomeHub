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

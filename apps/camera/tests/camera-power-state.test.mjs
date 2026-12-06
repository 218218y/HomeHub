import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { cameraPowerKey, cameraPowerState } from '../camera-power-state.mjs';

test('power intent survives a restart and both lenses share it within the same account', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homehub-power-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = pathToFileURL(directory + '/');
  const source = { did: 'private-physical-camera', model: 'dual', xiaomiAccount: 'private-account' };
  const main = cameraPowerKey({ ...source, lens: '0' });
  const second = cameraPowerKey({ ...source, lens: '1', host: 'replacement' });
  const other = cameraPowerKey({ ...source, xiaomiAccount: 'another-account' });
  assert.equal(main, second);
  const journal = cameraPowerState(root);
  await Promise.all([journal.set(main, 'verify'), journal.set(other, 'off')]);
  assert.doesNotMatch(await readFile(new URL('camera-power-state.json', root), 'utf8'), /private-|another-account/);
  const reopened = cameraPowerState(root);
  await reopened.load();
  assert.equal(reopened.get(second), 'verify');
  assert.equal(reopened.get(other), 'off');
  await reopened.set(second, undefined);
  assert.equal(reopened.get(main), undefined);
  assert.equal(reopened.get(other), 'off');
});

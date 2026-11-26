import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { applyCameraAddress, cameraAddresses, replacementSource } from '../camera-addresses.mjs';

const source = { did: 'test-device', model: 'mxiang.camera.c500os', lens: '1', host: '192.168.7.12', singleSource: true };
const moved = '192.168.7.19';
const configuredURL = 'xiaomi://test-account:region@192.168.7.12?did=test-device&model=mxiang.camera.c500os&channel=2&subtype=sd';

test('only changes the host of an idle, matching camera and lens', () => {
  const producers = [{ url: configuredURL }];
  assert.deepEqual(replacementSource(source, { producers, consumers: [] }, moved), {
    changed: true, url: configuredURL.replace(source.host, moved),
  });
  assert.equal(replacementSource(source, { producers, consumers: [{}] }, moved), null);
  assert.equal(replacementSource(source, { producers: [...producers, ...producers] }, moved), null);
  assert.equal(replacementSource({ ...source, lens: '0' }, { producers }, moved), null);
  assert.equal(replacementSource(source, { producers }, '8.8.8.8'), null);
  assert.equal(replacementSource(source, { producers: [{ url: configuredURL.replace('test-device', 'other') }] }, moved), null);
  assert.deepEqual(replacementSource(source, { producers: [{ url: configuredURL.replace(source.host, moved) }] }, moved), {
    changed: false,
  });
});

test('persists a verified address, shares it between the lenses, and removes stale overrides', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-address-test-'));
  const folder = pathToFileURL(dir + path.sep);
  const file = new URL('camera-addresses.json', folder);
  t.after(async () => { await unlink(file); await rmdir(dir); });
  const cached = cameraAddresses(folder);
  await cached.save(source, moved);
  assert.equal(await cameraAddresses(folder).get({ ...source, lens: '0' }), moved);
  assert.equal(await cached.get({ ...source, host: '192.168.7.13' }), undefined);
  assert.ok(!(await readFile(file, 'utf8')).includes(source.did));
  await cached.save(source, source.host);
  assert.equal(await cameraAddresses(folder).get(source), undefined);
});

test('both lenses are validated before a change and restored when a producer update fails', async () => {
  const main = configuredURL.replace('channel=2', 'channel=1');
  const configured = new Map([['main', { ...source, lens: '0' }], ['secondary', source]]);
  const urls = new Map([['main', main], ['secondary', configuredURL]]);
  const snapshot = () => Object.fromEntries([...urls].map(([name, url]) => [name, { producers: [{ url }] }]));
  let attempts = 0;
  let persisted = false;
  async function update(name, url) {
    urls.set(name, url);
    if (++attempts === 2) throw Error('Connection interrupted after applying the second change');
  }
  const persist = () => { persisted = true; };
  await assert.rejects(applyCameraAddress(configured, { main: snapshot().main }, source, moved, undefined, update, persist));
  const mixed = new Map(configured).set('secondary', { ...source, singleSource: false });
  await assert.rejects(applyCameraAddress(mixed, snapshot(), source, moved, undefined, update, persist));
  assert.equal(attempts, 0);
  await assert.rejects(applyCameraAddress(configured, snapshot(), source, moved, undefined, update, persist));
  assert.deepEqual([...urls], [['main', main], ['secondary', configuredURL]]);
  assert.equal(persisted, false);
  assert.equal(await applyCameraAddress(configured, snapshot(), source, moved, undefined, update, persist), true);
  assert.equal(persisted, true);
  assert.deepEqual([...urls.values()], [main.replace(source.host, moved), configuredURL.replace(source.host, moved)]);
});

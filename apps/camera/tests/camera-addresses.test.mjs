import assert from 'node:assert/strict';
import { addressKey } from '../camera-persistence.mts';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  applyCameraAddress,
  CameraAddressRollbackError,
  cameraAddresses,
  replacementSource,
  restoreCameraAddresses,
} from '../camera-addresses.mts';
import { addressRecovery, classifyAddressRecovery, reconcileAddress } from '../address-recovery.mts';
import { cameraPresentation, saveCameraPresentation } from '../camera-presentation.mts';

const configuredURL =
  'xiaomi://test-account:sg@192.168.7.12?did=test-device&model=mxiang.camera.c500os&channel=2&subtype=sd';
const source = {
  did: 'test-device',
  model: 'mxiang.camera.c500os',
  lens: '1',
  host: '192.168.7.12',
  singleSource: true,
  engineSource: configuredURL,
};
const moved = '192.168.7.19';
const redact = url => url.replace(/:\/\/[^@]+@/, '://***@');

test('address recovery identifies removed and reconfigured channels and resumes when the original group returns', () => {
  const key = addressKey(source);
  const records = { [key]: { channels: ['secondary'] } };
  const channels = new Map();
  assert.equal(classifyAddressRecovery(records, channels).orphans, 1);
  channels.set('secondary', { ...source, did: 'another-device' });
  assert.equal(classifyAddressRecovery(records, channels).orphans, 1);
  channels.set('secondary', source);
  assert.equal(classifyAddressRecovery(records, channels).orphans, 0);
  assert.equal(classifyAddressRecovery(records, channels).matched.get(key), source);
});

test('only changes the host of an idle, matching camera and lens', () => {
  const producers = [{ url: configuredURL }];
  assert.deepEqual(replacementSource(source, { producers, consumers: [] }, moved), {
    changed: true,
    previous: configuredURL,
    url: configuredURL.replace(source.host, moved),
  });
  assert.equal(replacementSource(source, { producers, consumers: [{}] }, moved), null);
  assert.equal(replacementSource(source, { producers: [...producers, ...producers] }, moved), null);
  assert.equal(replacementSource({ ...source, lens: '0' }, { producers }, moved), null);
  assert.equal(replacementSource(source, { producers }, '8.8.8.8'), null);
  assert.equal(
    replacementSource(source, { producers: [{ url: configuredURL.replace('test-device', 'other') }] }, moved),
    null,
  );
  assert.deepEqual(
    replacementSource(source, { producers: [{ url: configuredURL.replace(source.host, moved) }] }, moved),
    {
      changed: false,
    },
  );
});

test('engine redaction is used for comparison only and an idle source can be rebound in place', () => {
  const stream = { producers: [{ url: redact(configuredURL) }] };
  const result = replacementSource(source, stream, source.host, source.host, true);
  assert.deepEqual(result, { changed: true, previous: configuredURL, url: configuredURL });
  assert.equal(replacementSource({ ...source, engineSource: redact(configuredURL) }, stream, moved), null);
  assert.equal(
    replacementSource(
      source,
      { producers: [{ url: redact(configuredURL).replace('subtype=sd', 'subtype=hd') }] },
      moved,
    ),
    null,
  );
  assert.equal(
    replacementSource(source, { producers: [{ url: redact(configuredURL), format_name: 'xiaomi/miss' }] }, moved),
    null,
  );
});

test('persists a verified address, shares it between the lenses, and removes stale overrides', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-address-test-'));
  const folder = pathToFileURL(dir + path.sep);
  const file = new URL('camera-addresses.json', folder);
  t.after(async () => {
    await unlink(file);
    await rmdir(dir);
  });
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
  const configured = new Map([
    ['main', { ...source, lens: '0', engineSource: main }],
    ['secondary', source],
  ]);
  const urls = new Map([
    ['main', main],
    ['secondary', configuredURL],
  ]);
  const snapshot = () =>
    Object.fromEntries([...urls].map(([name, url]) => [name, { producers: [{ url: redact(url) }] }]));
  const read = async () => snapshot();
  let attempts = 0;
  let persisted = false;
  async function update(name, url) {
    urls.set(name, url);
    if (++attempts === 2) throw Error('Connection interrupted after applying the second change');
  }
  const persist = () => {
    persisted = true;
  };
  await assert.rejects(
    applyCameraAddress(configured, { main: snapshot().main }, source, moved, undefined, update, read, persist),
  );
  const mixed = new Map(configured).set('secondary', { ...source, singleSource: false });
  await assert.rejects(applyCameraAddress(mixed, snapshot(), source, moved, undefined, update, read, persist));
  assert.equal(attempts, 0);
  await assert.rejects(applyCameraAddress(configured, snapshot(), source, moved, undefined, update, read, persist));
  assert.deepEqual(
    [...urls],
    [
      ['main', main],
      ['secondary', configuredURL],
    ],
  );
  assert.equal(persisted, false);
  assert.equal(await applyCameraAddress(configured, snapshot(), source, moved, undefined, update, read, persist), true);
  assert.equal(persisted, true);
  assert.deepEqual([...urls.values()], [main.replace(source.host, moved), configuredURL.replace(source.host, moved)]);
});

test('a malformed address file is reported and preserved even after an earlier valid save', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-address-test-'));
  const folder = pathToFileURL(dir + path.sep);
  const file = new URL('camera-addresses.json', folder);
  t.after(async () => {
    await unlink(file);
    await rmdir(dir);
  });
  const addresses = cameraAddresses(folder);
  assert.equal(await addresses.issue(), null);
  await addresses.save(source, moved);
  const verified = await readFile(file, 'utf8');
  await writeFile(file, '{invalid');
  assert.equal(await addresses.get(source), undefined);
  assert.equal(await addresses.issue(), 'addressSettingsInvalid');
  await assert.rejects(addresses.save(source, '192.168.7.23'), /addressSettingsInvalid/);
  assert.equal(await readFile(file, 'utf8'), '{invalid');
  await writeFile(file, verified);
  assert.equal(await addresses.get(source), moved);
});

test('a partial engine change stays pending until every producer is confirmed restored', async () => {
  const configured = new Map([['secondary', source]]);
  let actual = configuredURL;
  let refuseRestore = true;
  const read = async () => ({ secondary: { producers: [{ url: actual }] } });
  const update = async (name, url) => {
    assert.equal(name, 'secondary');
    if (url === configuredURL && refuseRestore) return;
    actual = url;
  };
  let pending;
  await assert.rejects(
    applyCameraAddress(configured, await read(), source, moved, undefined, update, read, () => {
      throw new Error('storage unavailable');
    }),
    error => {
      assert.ok(error instanceof CameraAddressRollbackError);
      pending = error.entries;
      return true;
    },
  );
  assert.equal(await restoreCameraAddresses(pending, read, update), false);
  refuseRestore = false;
  assert.equal(await restoreCameraAddresses(pending, read, update), true);
  assert.equal(actual, configuredURL);
});

test('restarted address recovery rolls back or completes based on durable settings', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-address-test-'));
  const folder = pathToFileURL(dir + path.sep);
  const file = new URL('camera-address-recovery.json', folder);
  const settings = new URL('camera-addresses.json', folder);
  t.after(async () => {
    await unlink(file).catch(() => {});
    await unlink(settings).catch(() => {});
    await rmdir(dir);
  });
  const configured = new Map([['secondary', source]]);
  const key = addressKey(source);
  let actual = configuredURL;
  let refusePrevious = true;
  const read = async () => ({ secondary: { producers: [{ url: actual }] } });
  const update = async (_, url) => {
    if (!refusePrevious || url !== configuredURL) actual = url;
  };
  const addresses = cameraAddresses(folder);
  const first = addressRecovery(folder);
  await assert.rejects(
    applyCameraAddress(
      configured,
      await read(),
      source,
      moved,
      undefined,
      update,
      read,
      () => {
        throw new Error('storage unavailable');
      },
      first.transaction(source, moved, source.host),
    ),
    CameraAddressRollbackError,
  );
  const onDisk = await readFile(file, 'utf8');
  assert.doesNotMatch(onDisk, /test-account|region|xiaomi|test-device/);
  const restarted = addressRecovery(folder);
  const pending = (await restarted.load())[key];
  assert.equal(await reconcileAddress(pending, source, source.host, configured, read, update), false);
  refusePrevious = false;
  assert.equal(await reconcileAddress(pending, source, source.host, configured, read, update), true);
  assert.equal(actual, configuredURL);
  await restarted.finish(key);

  await restarted.transaction(source, moved, source.host).begin(['secondary']);
  await addresses.save(source, moved);
  const afterCommit = (await addressRecovery(folder).load())[key];
  assert.equal(
    await reconcileAddress(afterCommit, source, await addresses.get(source), configured, read, update),
    true,
  );
  assert.equal(new URL(actual).hostname, moved);
});

test('presentation edits preserve invalid neighboring records and unknown fields', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-presentation-test-'));
  const folder = pathToFileURL(dir + path.sep);
  const file = new URL('camera-presentation.json', folder);
  t.after(async () => {
    await unlink(file);
    await rmdir(dir);
  });
  const unknown = 'c'.repeat(24);
  const healthy = 'd'.repeat(24);
  const original = { [unknown]: { alias: 5 }, [healthy]: { alias: 'prior', room: '', extra: 7 } };
  await writeFile(file, JSON.stringify(original));
  assert.equal((await cameraPresentation(folder)).issue, 'presentationInvalid');
  await saveCameraPresentation(healthy, { alias: 'new', room: 'room' }, folder);
  await assert.rejects(saveCameraPresentation(unknown, { alias: 'new', room: 'room' }, folder), SyntaxError);
  const updated = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(updated[unknown], original[unknown]);
  const { editId, editScope, baseRevision, priorEdit, ...labels } = updated[healthy];
  assert.match(editId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ editScope, baseRevision, priorEdit }, { editScope: null, baseRevision: 0, priorEdit: null });
  assert.deepEqual(labels, { alias: 'new', room: 'room', extra: 7 });
  await writeFile(file, '{broken');
  await assert.rejects(saveCameraPresentation(healthy, { alias: 'new', room: 'room' }, folder), SyntaxError);
  assert.equal(await readFile(file, 'utf8'), '{broken');
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { signWebUiPreview, verifyWebUiPreview } from '../scripts/web-ui-preview.mjs';
import { openWebUiPreviewCache } from '../scripts/web-ui-preview-cache.mjs';
import { testWorkspace } from './workspace.mjs';

test('the compiled dashboard is an independently verifiable preview release', { timeout: 45000 }, async t => {
  const workspace = await testWorkspace(t, 'ui-preview');
  const bundle = join(workspace, 'bundle');
  await promisify(execFile)(process.execPath, ['hub/build-gateway.mjs', bundle], { windowsHide: true });
  const release = join(workspace, 'published');
  await mkdir(release);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const options = { trustedKey: publicKey, connectorApi: 1, minimumSequence: 2 };
  const signed = await signWebUiPreview(bundle, {
    source: 'a'.repeat(40), sequence: 2, connectorApi: { min: 1, max: 2 }, privateKey,
  });
  for (const [name, bytes] of signed) await writeFile(join(release, name), bytes, { flag: 'wx' });
  const verified = await verifyWebUiPreview(release, options);
  assert.equal(verified.release.entries.dashboard, 'gateway-home.js');
  assert.deepEqual(verified.files.get('gateway-home.js'), await readFile(join(bundle, 'gateway-home.js')));
  assert.equal(verified.files.size, 5);
  assert.equal((await verifyWebUiPreview(release, { ...options, connectorApi: 2 })).release.sequence, 2);
  await assert.rejects(verifyWebUiPreview(release, { ...options, connectorApi: 3 }), /Incompatible/);
  await assert.rejects(verifyWebUiPreview(release, { ...options, minimumSequence: 3 }), /older than policy/);
  await assert.rejects(verifyWebUiPreview(release, { ...options, trustedKey: generateKeyPairSync('ed25519').publicKey }), /signature/);

  const manifest = join(release, 'web-ui.json');
  const signature = join(release, 'web-ui.sig');
  const css = join(release, 'gateway-style.css');
  await unlink(signature);
  await assert.rejects(verifyWebUiPreview(release, options), /file set/);
  await writeFile(signature, signed.get('web-ui.sig'));
  await writeFile(manifest, signed.get('web-ui.json').toString().replace('"sequence":2', '"sequence":3'));
  await assert.rejects(verifyWebUiPreview(release, options), /signature/);
  await writeFile(manifest, signed.get('web-ui.json'));
  const altered = Buffer.from(signed.get('gateway-style.css'));
  altered[0] ^= 1;
  await writeFile(css, altered);
  await assert.rejects(verifyWebUiPreview(release, options), /integrity/);
  await writeFile(css, signed.get('gateway-style.css'));
  // The verified upload/serving snapshot consists of the already verified bytes.
  assert.deepEqual(verified.files.get('gateway-style.css'), signed.get('gateway-style.css'));
  const renamed = join(release, 'temporary.css');
  await rename(css, renamed);
  await rename(renamed, join(release, 'GATEWAY-STYLE.css'));
  await assert.rejects(verifyWebUiPreview(release, options), /file set/);
  await writeFile(join(bundle, 'private.json'), '{}');
  await assert.rejects(signWebUiPreview(bundle, { privateKey }), /file set/);
});

test('the preview cache activates verified UI, survives interrupted staging and rolls back without lowering its version floor', { timeout: 45000 }, async t => {
  const workspace = await testWorkspace(t, 'ui-preview-cache');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bundle = join(workspace, 'compiled');
  await promisify(execFile)(process.execPath, ['hub/build-gateway.mjs', bundle], { windowsHide: true });
  async function publish(sequence, min = 1) {
    const folder = join(workspace, 'published-' + sequence);
    await mkdir(folder);
    await appendFile(join(bundle, 'gateway-style.css'), '\n/* CSS release ' + sequence + ' */\n');
    const signed = await signWebUiPreview(bundle, {
      source: 'a'.repeat(40), sequence, connectorApi: { min, max: Math.max(min, 2) }, privateKey,
    });
    for (const [name, bytes] of signed) await writeFile(join(folder, name), bytes, { flag: 'wx' });
    return folder;
  }
  const original = await publish(1);
  const update = await publish(2);
  const incompatible = await publish(3, 3);
  const tampered = await publish(4);
  await appendFile(join(tampered, 'gateway-style.css'), '\nchanged');
  const root = join(workspace, 'cache');
  const policy = { trustedKey: publicKey, connectorApi: 1, minimumSequence: 1 };
  const cache = await openWebUiPreviewCache(root, policy);
  assert.equal(await cache.snapshot(), null);
  const first = await cache.activate(original);
  const runningTab = await cache.snapshot();
  const otherHandle = await openWebUiPreviewCache(root, policy);
  const [second, same] = await Promise.all([cache.activate(update), otherHandle.activate(update)]);
  assert.equal(second, same);
  assert.notEqual(second, first);
  assert.match(runningTab.files.get('gateway-style.css').toString(), /CSS release 1/);
  assert.doesNotMatch(runningTab.files.get('gateway-style.css').toString(), /CSS release 2/);
  assert.match((await cache.snapshot()).files.get('gateway-style.css').toString(), /CSS release 2/);
  await assert.rejects(otherHandle.activate(incompatible), /Incompatible/);
  await assert.rejects(otherHandle.activate(tampered), /integrity|size/);
  assert.equal((await cache.snapshot()).id, second);

  // A partial/staged copy has no pointer. Restart reads the verified slots
  // without depending on the upstream folders or the signing key.
  await mkdir(join(root, 'releases', '.stage-interrupted'));
  await writeFile(join(root, 'releases', '.stage-interrupted', 'gateway-home.js'), 'partial');
  await rename(original, join(workspace, 'original-offline'));
  await rename(update, join(workspace, 'update-offline'));
  const restarted = await openWebUiPreviewCache(root, policy);
  assert.equal((await restarted.snapshot()).id, second);
  await appendFile(join(root, 'releases', second, 'gateway-style.css'), 'corrupted');
  assert.equal((await restarted.snapshot()).id, first);
  assert.equal(await restarted.rollback(), first);
  assert.equal((await restarted.snapshot()).id, first);
  await assert.rejects(restarted.activate(join(workspace, 'update-offline')), /replay/);
  assert.equal(await (await openWebUiPreviewCache(root, { ...policy, connectorApi: 3 })).snapshot(), null);
  assert.equal(await (await openWebUiPreviewCache(root, { ...policy, trustedKey: generateKeyPairSync('ed25519').publicKey })).snapshot(), null);
});

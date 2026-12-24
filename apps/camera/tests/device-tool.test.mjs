import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('every native process is gated by the current manifest and binary', async t => {
  const root = await mkdtemp(join(tmpdir(), 'homehub-device-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['local', 'build']) await mkdir(join(root, directory));
  for (const file of ['device-tool.mts', 'device-protocol.mts', 'address-conflicts.mts'])
    await copyFile(new URL('../' + file, import.meta.url), join(root, file));
  const pin = { revision: 'a'.repeat(40), internalSha256: 'b'.repeat(64), go2rtc: '1.10.0' };
  await writeFile(join(root, 'build', 'bridge-source.json'), JSON.stringify(pin));
  const binary = join(root, 'local', 'camera-device.exe');
  const manifest = join(root, 'local', 'camera-device.json');
  const content = 'a known binary fixture';
  const valid = {
    sha256: createHash('sha256').update(content).digest('hex'),
    bridgeRevision: pin.revision,
    bridgeSourceSha256: pin.internalSha256,
    go2rtcLibrary: pin.go2rtc,
    go: 'go1.26.11 windows/amd64',
  };
  await writeFile(binary, content);
  const tool = await import(pathToFileURL(join(root, 'device-tool.mts')).href);
  const signal = new AbortController().signal;
  await assert.rejects(tool.startTool({}, 'inventory', {}, signal), { message: 'unverifiedBuild' });
  await writeFile(manifest, JSON.stringify(valid));
  assert.equal((await tool.verifyBuild()).verified, true);
  await writeFile(manifest, JSON.stringify({ ...valid, bridgeRevision: 'd'.repeat(40) }));
  for (const operation of ['inventory', 'step', 'locate', 'session', 'catalog']) {
    await assert.rejects(tool.startTool({}, operation, {}, signal), { message: 'unverifiedBuild' });
  }
  await writeFile(manifest, JSON.stringify(valid));
  assert.equal((await tool.verifyBuild()).verified, true);
  await writeFile(binary, content + '!');
  await assert.rejects(tool.startTool({}, 'session', {}, signal), { message: 'unverifiedBuild' });
  assert.equal(tool.activeWorkers(), 0);
});

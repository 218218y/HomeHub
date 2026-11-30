import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';

const run = promisify(execFile);

test('changed updates compare committed source with each installed build', {
  skip: process.platform !== 'win32', timeout: 60000,
}, async t => {
  const root = await testWorkspace(t, 'maintenance');
  const install = join(root, 'install');
  const data = join(root, 'data');
  const options = { cwd: root, env: { ...process.env, HOMEHUB_INSTALL: install, HOMEHUB_DATA: data }, windowsHide: true };
  const git = async (...args) => (await run('git', args, options)).stdout.trim();
  async function file(path, contents) {
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, contents);
  }
  await git('init', '--quiet');
  await file(join(root, '.gitignore'), '/install/\n/data/\n');
  for (const name of ['Common.ps1', 'Get-Affected.ps1']) {
    await file(join(root, 'scripts', name), await fs.readFile(new URL(`../scripts/${name}`, import.meta.url)));
  }
  await file(join(root, 'config', 'apps.json'), await fs.readFile(new URL('../config/apps.json', import.meta.url)));
  const shared = join(root, 'shared', 'python', 'local_home', 'source.py');
  await file(shared, 'value = 1\n');
  const commit = async message => {
    await git('add', '.');
    await git('-c', 'user.name=HomeHub Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--no-verify', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const previous = await commit('initial source');
  await file(shared, 'value = 2\n');
  const current = await commit('change shared scheduler');
  const buildId = 'a'.repeat(32);
  await file(join(install, 'platform.active'), buildId);
  await file(join(install, 'runtime', buildId, 'release.json'), JSON.stringify({ commit: current, dirty: false }));
  for (const [id, revision] of [['climate', previous], ['lighting', current], ['switcher', previous]]) {
    await file(join(data, 'state', id + '.json'), JSON.stringify({ active: { buildId } }));
    await file(join(install, 'releases', id, buildId, 'release.json'), JSON.stringify({ commit: revision, dirty: false }));
  }
  async function affected(...args) {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(root, 'scripts', 'Get-Affected.ps1'), ...args], options);
    return stdout.trim().split(/\r?\n/).filter(Boolean);
  }
  assert.deepEqual(await affected('-AgainstInstalled'), ['climate', 'switcher']);
  assert.deepEqual(await affected('-Since', previous), ['climate', 'lighting', 'switcher', 'aircare']);
  assert.deepEqual(await affected('-Since', current), []);
  await file(join(root, 'apps', 'camera', 'build', 'config-check', 'main.go'), 'package main\n');
  assert.deepEqual(await affected('-Since', current), ['platform', 'camera']);
  await fs.unlink(join(root, 'apps', 'camera', 'build', 'config-check', 'main.go'));
  const cameraPackage = join(root, 'apps', 'camera', 'build', 'internal', 'configprofile', 'config.go');
  await file(cameraPackage, 'package configprofile\n');
  assert.deepEqual(await affected('-Since', current), ['platform', 'camera']);
  await fs.unlink(cameraPackage);
  const goModuleLookup = join(root, 'apps', 'camera', 'build', 'Get-GoModuleDirectory.ps1');
  await file(goModuleLookup, 'function Get-GoModuleDirectory {}');
  assert.deepEqual(await affected('-Since', current), ['platform', 'camera']);
  await fs.unlink(goModuleLookup);
  await file(join(root, 'shared', 'node', 'camera-persistence.mts'), 'export {};');
  assert.deepEqual(await affected('-Since', current), ['platform', 'hub', 'camera']);
  await fs.unlink(join(root, 'shared', 'node', 'camera-persistence.mts'));
  await file(join(root, 'shared', 'ui', 'react', 'device-ui.tsx'), 'export {};');
  assert.deepEqual(await affected('-Since', current), ['hub', 'camera', 'lighting', 'switcher', 'aircare']);
  await fs.unlink(join(root, 'shared', 'ui', 'react', 'device-ui.tsx'));
  await file(join(root, 'shared', 'ui', 'react', 'device-client.ts'), 'export {};');
  assert.deepEqual(await affected('-Since', current), ['hub', 'camera', 'dreame', 'climate', 'lighting', 'switcher', 'aircare']);
  await fs.unlink(join(root, 'shared', 'ui', 'react', 'device-client.ts'));
  await file(join(root, 'scripts', 'build-device-web.mjs'), 'export {};');
  assert.deepEqual(await affected('-Since', current), ['camera', 'lighting', 'switcher', 'aircare']);
  const configPath = join(root, 'config', 'apps.json');
  const registry = JSON.parse(await fs.readFile(configPath, 'utf8'));
  registry.apps['fixture-device'] = { ...registry.apps.lighting };
  registry.ports['fixture-device'] = 40121;
  await file(configPath, JSON.stringify(registry));
  const withFixture = await commit('register a synthetic component');
  await file(join(root, 'apps', 'fixture-device', 'application.py'), 'VERSION = "1.0.0"\n');
  assert.deepEqual(await affected('-Since', withFixture), ['fixture-device']);
  await file(shared, 'value = 3\n');
  assert.deepEqual(await affected('-Since', withFixture), ['climate', 'lighting', 'switcher', 'aircare', 'fixture-device']);
});

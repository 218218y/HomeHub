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

test('update menu resolves numbers and names through the same component selection', {
  skip: process.platform !== 'win32', timeout: 120000,
}, async t => {
  const root = await testWorkspace(t, 'update-menu');
  const scripts = join(root, 'scripts');
  const config = join(root, 'config');
  await fs.mkdir(scripts);
  await fs.mkdir(config);
  const registry = JSON.parse(await fs.readFile(new URL('../config/apps.json', import.meta.url), 'utf8'));
  const ids = Object.keys(registry.apps);
  const choices = ['all', ...ids, 'platform', 'changed'];
  await fs.writeFile(join(config, 'apps.json'), JSON.stringify(registry));
  await fs.copyFile(new URL('../scripts/Update.ps1', import.meta.url), join(scripts, 'Update.ps1'));
  await fs.copyFile(new URL('../Update.cmd', import.meta.url), join(root, 'Update.cmd'));
  // Exercise the real entry script and its selection/dispatch without a real installation or build.
  await fs.writeFile(join(scripts, 'Common.ps1'), `
$ErrorActionPreference = 'Stop'
$RootDirectory = Split-Path -Parent $PSScriptRoot
$DataRoot = Join-Path $RootDirectory 'data'
$PlatformPointer = Join-Path $RootDirectory 'platform.active'
function ReadHomeHubRegistry { Get-Content -LiteralPath "$RootDirectory/config/apps.json" -Raw -Encoding UTF8 | ConvertFrom-Json }
function OpenHomeHubArtifacts {}
function PackagePath([string]$id) { Join-Path $RootDirectory "packages/$id" }
function WithPlatformLock([scriptblock]$action) { & $action }
function UpdatePlatform { @{ unchanged = $false } }
function StartHomeHubSupervisor {}
function InvokeHomeHub { '{"unchanged":false}' }
`);
  await fs.writeFile(join(scripts, 'Build.ps1'), `param([string]$Component)
Add-Content -LiteralPath "$PSScriptRoot/../builds.txt" -Value $Component
`);
  await fs.writeFile(join(scripts, 'Get-Affected.ps1'), `param([string]$Since, [switch]$AgainstInstalled)
$mode = if ($AgainstInstalled) { 'AgainstInstalled' } else { "Since:$Since" }
Set-Content -LiteralPath "$PSScriptRoot/../comparison.txt" -Value $mode
if ($Since -ne 'none') { 'camera' }
`);
  await fs.writeFile(join(scripts, 'interactive.ps1'), `param([string]$EncodedSelection, [switch]$PackagesOnly)
$Selection = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedSelection))
function Read-Host([string]$Prompt) { Write-Host ($Prompt + ": " + $Selection); return $Selection }
& "$PSScriptRoot/Update.ps1" -PackagesOnly:$PackagesOnly
`);
  await fs.writeFile(join(root, 'platform.active'), 'fixture');
  await fs.mkdir(join(root, 'data', 'state'), { recursive: true });
  async function register(id) {
    await fs.writeFile(join(root, 'data', 'state', id + '.json'), '{}');
    const folder = join(root, 'packages', id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(join(folder, 'release.json'), '{}');
  }
  for (const id of ['platform', ...ids]) await register(id);
  const options = { cwd: root, windowsHide: true, timeout: 15000 };
  const ps = (script, ...args) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', join(scripts, script + '.ps1'), ...args], options);
  const update = (...args) => ps('Update', ...args);
  const interactive = (selection, ...args) => ps('interactive', Buffer.from(selection).toString('base64'), ...args);
  const selected = ({ stdout }) => JSON.parse(stdout.trim().split(/\r?\n/).at(-1)).components.map(x => {
    assert.equal(x.result, 'updated');
    return x.id;
  });
  const comparison = async () => (await fs.readFile(join(root, 'comparison.txt'), 'utf8')).trim();
  const menu = await interactive('3');
  assert.deepEqual(selected(menu), ['camera']);
  assert.deepEqual([...menu.stdout.matchAll(/^\s*(\d+)\. ([a-z][a-z0-9-]*)\b/gm)].map(m => [Number(m[1]), m[2]]),
    choices.map((name, i) => [i + 1, name]));
  assert.deepEqual(selected(await interactive('  CAMERA  ')), ['camera']);
  assert.deepEqual(selected(await interactive('1')), ['platform', ...ids]);
  for (const id of ids) {
    assert.deepEqual(selected(await update(String(choices.indexOf(id) + 1), '-PackagesOnly')), [id]);
  }
  assert.deepEqual(selected(await update(String(choices.indexOf('platform') + 1))), ['platform']);
  assert.deepEqual(selected(await interactive(String(choices.length))), ['camera']);
  assert.equal(await comparison(), 'AgainstInstalled');
  assert.deepEqual(selected(await update('changed', '-Since', 'fixture-revision')), ['camera']);
  assert.equal(await comparison(), 'Since:fixture-revision');
  assert.deepEqual(selected(await update(String(choices.length), '-Since', 'fixture-revision')), ['camera']);
  assert.equal(await comparison(), 'Since:fixture-revision');
  assert.match((await update('changed', '-Since', 'none')).stdout, /No affected components\./);
  assert.deepEqual(selected(await run('cmd.exe', ['/d', '/c', 'Update.cmd', '3'], options)), ['camera']);
  const builds = await fs.readFile(join(root, 'builds.txt'), 'utf8');
  for (const invalid of ['0', String(choices.length + 1), '999999999999999999999', '-1', '3.5', 'unknown', ' ']) {
    await assert.rejects(interactive(invalid), /Invalid component number|Unknown component/);
  }
  await assert.rejects(update('changed', '-PackagesOnly'), /requires the development checkout/);
  await assert.rejects(interactive(String(choices.length), '-PackagesOnly'), /requires the development checkout/);
  assert.equal(await fs.readFile(join(root, 'builds.txt'), 'utf8'), builds);
  await fs.unlink(join(root, 'data', 'state', 'camera.json'));
  await assert.rejects(update('3', '-PackagesOnly'), /Install camera before updating it/);
  await register('camera');
  const fixture = 'fixture-device';
  registry.apps[fixture] = { ...registry.apps.lighting };
  await fs.writeFile(join(config, 'apps.json'), JSON.stringify(registry));
  await register(fixture);
  assert.deepEqual(selected(await interactive(String(ids.length + 2))), [fixture]);
  assert.deepEqual(selected(await interactive(String(choices.length + 1))), ['camera']);
  await fs.unlink(join(scripts, 'Get-Affected.ps1'));
  const packagedMenu = await interactive('3');
  assert.match(packagedMenu.stdout, /changed - Unavailable/);
  assert.deepEqual(selected(packagedMenu), ['camera']);
  await assert.rejects(update(String(choices.length + 1)), /requires the development checkout/);
});

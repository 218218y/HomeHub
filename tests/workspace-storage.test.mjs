import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';

const run = promisify(execFile);

test(
  'workspace cleanup retains referenced packages and verified distributions',
  {
    skip: process.platform !== 'win32',
    timeout: 30000,
  },
  async t => {
    const workspace = await testWorkspace(t, 'storage');
    const artifacts = join(workspace, 'artifacts');
    const local = join(workspace, 'fake-local');
    const data = join(local, 'HomeHub');
    const configuredRun = join(workspace, '.test-state', 'setup-Live12');
    const configuredData = join(configuredRun, 'data');
    const env = {
      ...process.env,
      LOCALAPPDATA: local,
      HOMEHUB_DATA: configuredData,
      HOMEHUB_INSTALL: join(local, 'Programs', 'HomeHub'),
    };
    async function file(path, value) {
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, value);
    }
    for (const name of ['Build', 'Clean-Workspace', 'Common', 'WorkspaceStorage', 'WorkspaceWebAccess']) {
      await file(
        join(workspace, 'scripts', name + '.ps1'),
        await fs.readFile(new URL(`../scripts/${name}.ps1`, import.meta.url)),
      );
    }
    await file(join(workspace, 'config', 'apps.json'), '{"apps":{"hub":{}}}');

    const [latest, active, previous, stale, linked] = ['1', '2', '3', '4', '5'].map(value => value.repeat(32));
    for (const buildId of [latest, active, previous, stale, linked]) {
      const base = join(artifacts, 'hub-' + buildId);
      await file(join(base, 'release.json'), JSON.stringify({ id: 'hub', buildId }));
      await file(base + '.zip', 'zip');
      await file(base + '.zip.sha256', 'checksum');
    }
    await file(join(artifacts, 'hub.latest'), 'hub-' + latest);
    await file(
      join(data, 'state', 'hub.json'),
      JSON.stringify({ active: { buildId: active }, previous: { buildId: previous } }),
    );
    const protectedFile = join(data, 'sentinel');
    await file(protectedFile, 'keep');
    const linkedPath = join(artifacts, 'hub-' + linked);
    await fs.symlink(data, join(linkedPath, 'linked-data'), 'junction');

    const distribution = async (day, marker) => {
      const folder = join(artifacts, `HomeHub-Windows-x64-2026010${day}-123000-${day.toString().repeat(8)}`);
      const digest = 'a'.repeat(64);
      await file(join(folder, 'HomeHub-Setup.exe'), 'installer');
      await file(join(folder, 'HomeHub-Setup.exe.sha256'), digest + '  HomeHub-Setup.exe');
      if (marker) await file(join(folder, marker), digest);
      await file(folder + '.zip', 'zip');
      await file(folder + '.zip.sha256', 'checksum');
      const date = new Date(Date.UTC(2026, 0, day));
      await fs.utimes(folder, date, date);
      return folder;
    };
    const obsolete = await distribution(1);
    const signed = await distribution(2, 'authenticode.passed');
    const clean = await distribution(3, 'clean-windows.passed');
    const current = await distribution(4);

    const oldRun = join(workspace, '.test-state', 'lifecycle-Old123');
    const newRun = join(workspace, '.test-state', 'lifecycle-New123');
    const unknown = join(workspace, '.test-state', 'keep-file.txt');
    await file(join(oldRun, 'data.json'), '{}');
    await file(join(newRun, 'data.json'), '{}');
    await file(join(configuredData, 'sentinel'), 'keep');
    await file(unknown, 'keep');
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    await fs.utimes(oldRun, old, old);
    await fs.utimes(configuredRun, old, old);

    const cargoCache = join(artifacts, 'build-cache', 'dreame', 'fixture', 'cargo-target', 'sentinel');
    await file(cargoCache, 'retain compiled dependency');

    const cleanup = (...args) =>
      run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(workspace, 'scripts', 'Clean-Workspace.ps1'),
          ...args,
        ],
        { env, windowsHide: true },
      );
    assert.match((await cleanup()).stdout, /Would remove/);
    await fs.access(obsolete);
    await fs.access(oldRun);
    await cleanup('-Apply');
    for (const path of [
      obsolete,
      obsolete + '.zip',
      obsolete + '.zip.sha256',
      oldRun,
      join(artifacts, 'hub-' + stale),
      ...[active, previous].map(id => join(artifacts, 'hub-' + id + '.zip')),
    ]) {
      await assert.rejects(fs.access(path), { code: 'ENOENT' });
    }
    for (const path of [
      signed,
      clean,
      current,
      newRun,
      unknown,
      protectedFile,
      configuredData,
      join(linkedPath, 'release.json'),
      join(artifacts, 'hub-' + latest + '.zip'),
      ...[latest, active, previous].map(id => join(artifacts, 'hub-' + id, 'release.json')),
      cargoCache,
    ])
      await fs.access(path);
    assert.match((await cleanup('-BuildCache')).stdout, /Would remove/);
    await fs.access(cargoCache);
    await cleanup('-BuildCache', '-Apply');
    await assert.rejects(fs.access(cargoCache), { code: 'ENOENT' });
    await fs.access(protectedFile);
  },
);

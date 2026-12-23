import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, cp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { release, seal } from '../platform/integrity.mjs';
import { testWorkspace } from './workspace.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const distribution = resolve(process.env.HOMEHUB_TEST_DISTRIBUTION || source);
const exec = promisify(execFile);
const newId = () => crypto.randomUUID().replaceAll('-', '');

test(
  'a registered synthetic component installs, updates, backs up, rolls back and restores',
  { timeout: 280000 },
  async t => {
    let close;
    const workspace = await testWorkspace(t, 'registered-component', () => close?.());
    const data = join(workspace, 'data');
    const install = join(workspace, 'install');
    const bundle = join(workspace, 'bundle');
    const artifacts = join(bundle, 'artifacts');
    const scripts = join(bundle, 'scripts');
    const id = 'fixture-device';
    const env = {
      ...process.env,
      HOMEHUB_DATA: data,
      HOMEHUB_INSTALL: install,
      LOCALAPPDATA: join(workspace, 'local'),
      HOMEHUB_TEST_LOCAL_ONLY: '1',
    };
    const options = { cwd: workspace, env, windowsHide: true };
    await mkdir(data);
    await mkdir(artifacts, { recursive: true });
    await mkdir(scripts);
    for (const name of ['Common.ps1', 'Install.ps1', 'Update.ps1', 'Manage.ps1', 'Repair.ps1']) {
      await cp(join(source, 'scripts', name), join(scripts, name));
    }
    await cp(join(source, 'windows', 'DirectoryReplacement.cs'), join(scripts, 'DirectoryReplacement.cs'));
    const socket = createServer();
    const port = await new Promise((listen, reject) => {
      socket.once('error', reject);
      socket.listen(0, '127.0.0.1', () => listen(socket.address().port));
    });
    await new Promise(done => socket.close(done));

    const pointer = (await readFile(join(distribution, 'artifacts', 'platform.latest'), 'utf8')).trim();
    const original = join(distribution, 'artifacts', pointer);
    const { files, ...base } = await release(original, 'platform');
    const config = JSON.parse(await readFile(join(original, 'apps.json'), 'utf8'));
    // Only the fixture has a package here, and like AirCare it is not part of a first default installation.
    for (const app of Object.values(config.apps)) app.installDefault = false;
    config.apps[id] = {
      label: 'Synthetic device',
      adapter: 'node',
      entry: 'server.mjs',
      page: '/',
      health: '/health',
      service: id,
      dataSchema: 1,
      gateway: false,
      persistent: ['state.json'],
      requiredPersistent: ['state.json'],
      installDefault: false,
    };
    config.ports[id] = port;
    async function platformFixture() {
      const build = newId();
      const folder = join(artifacts, 'platform-' + build);
      await cp(original, folder, { recursive: true });
      await writeFile(join(folder, 'apps.json'), JSON.stringify(config));
      await seal(folder, { ...base, buildId: build });
      await writeFile(join(artifacts, 'platform.latest'), 'platform-' + build);
      return build;
    }
    await platformFixture();

    async function fixture(version) {
      const build = newId();
      const folder = join(artifacts, id + '-' + build);
      await mkdir(folder);
      await writeFile(
        join(folder, 'server.mjs'),
        `
      import { createServer } from 'node:http';
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
      const data = process.argv[process.argv.indexOf('--data') + 1];
      const state = join(data, 'state.json');
      if (!existsSync(state)) writeFileSync(state, '{"value":"initial"}');
      const server = createServer((request, response) => response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ service: 'fixture-device', version: '${version}', processId: process.pid,
          preflight: process.env.HOMEHUB_PREFLIGHT === '1' })));
      server.listen(port, '127.0.0.1');
      setInterval(() => { if (process.env.HOMEHUB_STOP_FILE && existsSync(process.env.HOMEHUB_STOP_FILE)) server.close(() => process.exit()); }, 100);
    `,
      );
      await seal(folder, {
        id,
        version,
        buildId: build,
        apiVersion: 1,
        dataSchema: 1,
        offlinePreflight: 1,
        gracefulStop: 1,
      });
      await writeFile(join(artifacts, id + '.latest'), id + '-' + build);
      return build;
    }
    const activePlatform = async () => (await readFile(join(install, 'platform.active'), 'utf8')).trim();
    const cli = async (command, ...args) => {
      const runtime = join(install, 'runtime', await activePlatform());
      return JSON.parse(
        (await exec(join(runtime, 'node.exe'), ['--no-warnings', join(runtime, 'cli.mjs'), command, ...args], options))
          .stdout,
      );
    };
    close = async () => {
      await cli('shutdown').catch(() => {});
      await cli('wait-exit').catch(() => {});
    };
    const ps = (script, ...args) =>
      exec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-File', join(scripts, script + '.ps1'), ...args],
        options,
      );
    const state = async () => JSON.parse(await readFile(join(data, 'state', id + '.json'), 'utf8'));
    const stateFile = entry => join(data, 'apps', id, entry.active.generation, 'state.json');
    const v1 = await fixture('1.0.0');
    await ps('Install', id, '-PackagesOnly');
    const current = (await cli('status')).apps.find(app => app.id === id);
    assert.equal(current.status, 'ready');
    assert.equal(current.routable, false);
    assert.equal(current.active.buildId, v1);
    await writeFile(stateFile(await state()), '{"value":"saved"}');
    const backup = await cli('backup-portable', id);
    assert.deepEqual(backup.apps, [id]);
    assert.equal(await readFile(join(data, 'backups', backup.id, id, 'state.json'), 'utf8'), '{"value":"saved"}');
    const v2 = await fixture('1.0.1');
    await ps('Update', id, '-PackagesOnly');
    assert.equal((await state()).active.buildId, v2);
    await ps('Repair', id);
    assert.equal((await cli('rollback', id)).buildId, v1);
    await writeFile(stateFile(await state()), '{"value":"later"}');
    assert.deepEqual((await cli('restore-portable', id, backup.id)).restored, [id]);
    assert.equal(await readFile(stateFile(await state()), 'utf8'), '{"value":"saved"}');

    // An uninstall removes the program files and keeps the state and the data.
    await cli('shutdown');
    await cli('wait-exit');
    await rm(join(install, 'releases', id), { recursive: true, maxRetries: 10, retryDelay: 200 });
    const nextPlatform = await platformFixture();
    const { stdout } = await ps('Update', 'platform', '-PackagesOnly');
    assert.match(stdout, new RegExp(`The files of ${id} are missing`), 'the missing component is named');
    assert.equal(await activePlatform(), nextPlatform, 'a component without files does not block a Platform update');
    const v3 = await fixture('1.0.2');
    await ps('Install', 'all', '-PackagesOnly');
    const restored = await state();
    assert.equal(restored.active.buildId, v3, 'a reinstall brings back an optional component that was in use');
    assert.equal(restored.desired, 'running');
    assert.equal(await readFile(stateFile(restored), 'utf8'), '{"value":"saved"}', 'its data is kept');
    assert.equal((await cli('status')).apps.find(app => app.id === id).status, 'ready');
    await assert.rejects(access(join(data, 'state', 'camera.json')), { code: 'ENOENT' });
  },
);

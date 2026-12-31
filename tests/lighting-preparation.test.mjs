import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { seal } from '../platform/integrity.mts';
import { windowsChildHost } from '../scripts/dev/child-host.mts';
import { testWorkspace } from './workspace.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

test(
  'The isolated Windows supervisor retains a Lighting preparation through restart and resumes saved intent',
  {
    skip: process.platform !== 'win32',
    timeout: 120000,
  },
  async t => {
    let manager;
    const scratch = await testWorkspace(t, 'lighting-supervisor', async () => {
      if (!manager) return;
      const active = await cli('dev-lighting-status').catch(() => null);
      if (active?.id) await cli('dev-lighting-release', 'lighting', active.id).catch(() => {});
      await cli('stop', 'lighting').catch(() => {});
      await cli('shutdown').catch(() => {});
      if (await Promise.race([manager.closed.then(() => false), delay(1500, true, { ref: false })]))
        manager.child.kill();
      await manager.closed;
    });
    const install = join(scratch, 'install');
    const data = join(scratch, 'data');
    const runtime = join(scratch, 'platform');
    const buildId = 'a'.repeat(32);
    const generation = 'b'.repeat(32);
    const preparation = 'c'.repeat(32);
    const releaseDir = join(install, 'releases/lighting', buildId);
    const generationDir = join(data, 'apps/lighting', generation);
    const options = {
      cwd: scratch,
      windowsHide: true,
      env: {
        ...process.env,
        HOMEHUB_INSTALL: install,
        HOMEHUB_DATA: data,
        HOMEHUB_REGISTRY: join(runtime, 'apps.json'),
        HOMEHUB_PLATFORM_TRIAL: '',
        HOMEHUB_TEST_LOCAL_ONLY: '1',
      },
    };
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    await Promise.all([
      cp(join(root, 'platform'), runtime, { recursive: true }),
      cp(join(root, 'shared/node'), join(scratch, 'shared/node'), { recursive: true }),
      cp(join(root, 'shared/contracts'), join(scratch, 'shared/contracts'), { recursive: true }),
      mkdir(releaseDir, { recursive: true }),
      mkdir(generationDir, { recursive: true }),
      mkdir(join(data, 'state'), { recursive: true }),
    ]);
    await cp(join(root, 'config/home.json'), join(runtime, 'home.json'));
    await exec(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'windows/Build.ps1'),
        '-OutputDirectory',
        runtime,
      ],
      { ...options, timeout: 25000 },
    );
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const origin = 'http://127.0.0.1:' + port;
    const config = JSON.parse(await readFile(join(root, 'config/apps.json'), 'utf8'));
    config.ports.lighting = port;
    const { build, ...spec } = config.apps.lighting;
    config.apps.lighting = { ...spec, entry: 'fixture.mjs', adapter: 'node' };
    await writeFile(join(runtime, 'apps.json'), JSON.stringify(config));
    const state = { active: { buildId, generation }, previous: null, desired: 'running' };
    const statePath = join(data, 'state/lighting.json');
    const readState = async () => JSON.parse(await readFile(statePath, 'utf8'));
    await writeFile(statePath, JSON.stringify(state));
    await writeFile(
      join(releaseDir, 'fixture.mjs'),
      `
    import { createServer } from 'node:http';
    import { existsSync } from 'node:fs';
    const app = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ service: 'lighting-diagnostics', version: '1.0.0', processId: process.pid, running: true }));
    });
    app.listen(${port}, '127.0.0.1');
    const timer = setInterval(() => {
      if (existsSync(process.env.HOMEHUB_STOP_FILE)) {
        clearInterval(timer);
        app.close();
      }
    }, 40);
  `,
    );
    await seal(releaseDir, {
      id: 'lighting',
      buildId,
      version: '1.0.0',
      apiVersion: 1,
      dataSchema: 1,
      gracefulStop: 1,
    });
    const host = await windowsChildHost();

    function start() {
      const child = spawn(host, [process.execPath, join(runtime, 'supervisor.mts')], {
        ...options,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      child.stdin.on('error', () => {});
      let stderr = '';
      child.stderr.on('data', chunk => {
        stderr += chunk;
      });
      manager = { child, closed: once(child, 'close'), stderr: () => stderr };
    }
    async function cli(...args) {
      const result = await exec(process.execPath, [join(runtime, 'cli.mjs'), ...args], { ...options, timeout: 12000 });
      return JSON.parse(result.stdout);
    }
    async function until(check) {
      for (let i = 0; i < 80; i++) {
        assert.equal(manager.child.exitCode, null, manager.stderr());
        const result = await check().catch(() => null);
        if (result) return result;
        await delay(125);
      }
      assert.fail('Timed out waiting for the test supervisor. ' + manager.stderr());
    }
    const app = async () => (await cli('status')).apps.find(item => item.id === 'lighting');
    start();
    await until(async () => (await app()).status === 'ready');
    const contenders = await Promise.allSettled([
      cli('dev-lighting-prepare', 'lighting', preparation),
      cli('dev-lighting-prepare', 'lighting', 'd'.repeat(32)),
    ]);
    assert.equal(contenders.filter(result => result.status === 'fulfilled').length, 1);
    const held = await cli('dev-lighting-status');
    assert.equal(held.status, 'quiesced');
    assert.equal(held.desired, 'running');
    assert.equal((await app()).status, 'maintenance');
    assert.deepEqual(await readState(), state);
    await assert.rejects(fetch(origin));
    await assert.rejects(cli('restart', 'lighting'), /active DEV preparation/);
    await assert.rejects(cli('queue-operation', 'stop', 'lighting'), /before maintenance/);
    await assert.rejects(cli('shutdown'), /Release the Lighting DEV preparation/);
    manager.child.kill();
    await manager.closed;
    start();
    await until(async () => (await cli('dev-lighting-status')).status === 'recovery-required');
    assert.equal((await app()).status, 'maintenance');
    await assert.rejects(fetch(origin));
    assert.deepEqual(await readState(), state);
    await cli('dev-lighting-release', 'lighting', held.id);
    await until(async () => (await app()).status === 'ready');
    assert.deepEqual(await readState(), state);

    await cli('stop', 'lighting');
    const stopped = await readState();
    assert.equal(stopped.desired, 'stopped');
    assert.equal((await cli('dev-lighting-prepare', 'lighting', preparation)).desired, 'stopped');
    await cli('dev-lighting-release', 'lighting', preparation);
    assert.equal((await app()).status, 'stopped');
    assert.deepEqual(await readState(), stopped);
  },
);

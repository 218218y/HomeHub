import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { components, describeComponents, productionPorts, root } from './config.mts';
import { ownedResources } from './resources.mts';
import { testWorkspace } from '../../tests/workspace.mjs';
import { windowsChildHost } from './child-host.mts';

const run = promisify(execFile);
const args = [
  ...(process.versions.node.startsWith('22.') ? ['--experimental-strip-types'] : []),
  'scripts/dev/main.mts',
];
const options = { cwd: root, windowsHide: true, timeout: 15000 };
const cli = (...extra) => run(process.execPath, [...args, ...extra], options);
const status = async () => JSON.parse((await cli('status', '--json')).stdout);
const waitForExit = child =>
  new Promise((resolve, reject) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', reject);
  });
function start(...extra) {
  const child = spawn(process.execPath, [...args, ...extra], {
    ...options,
    timeout: undefined,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', chunk => {
      log += chunk;
    });
  return { child, exit: waitForExit(child), log: () => log };
}
async function getPort() {
  const newest = Math.max(...Object.values(components).map(component => component.backendPort ?? component.port));
  const installedPorts = productionPorts();
  for (let attempt = 0; attempt < 32; attempt++) {
    const offset = randomInt(1, 65536 - newest);
    let port;
    try {
      port = describeComponents(undefined, { offset, installedPorts }).hub.port;
    } catch (error) {
      if (!error.message.includes('overlaps a reserved port')) throw error;
      continue;
    }
    const listener = createServer();
    try {
      await new Promise((resolve, reject) => listener.once('error', reject).listen(port, '127.0.0.1', resolve));
      return { port, close: () => new Promise(resolve => listener.close(resolve)) };
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
    }
  }
  assert.fail('Could not reserve a free port with a valid offset for all DEV components');
}
async function ready(manager) {
  for (let i = 0; i < 45; i++) {
    const result = await status();
    if (result.phase === 'ready') {
      assert.equal(result.pid, manager.child.pid);
      return result;
    }
    assert.equal(manager.child.exitCode, null, manager.log());
    await delay(100);
  }
  assert.fail(manager.log());
}

test('Manager excludes duplicate launches and reports only its own listeners', { timeout: 65000 }, async t => {
  assert.equal((await status()).phase, 'stopped');
  const probe = await getPort();
  const offset = String(probe.port - components.hub.port);
  await probe.close();
  const manager = start('hub', '--port-offset', offset, '--no-browser');
  t.after(async () => {
    if (manager.child.exitCode === null && manager.child.signalCode === null) {
      manager.child.kill();
      await manager.exit;
    }
  });
  const running = await ready(manager);
  await assert.rejects(cli('hub', '--no-browser'), /already owns this workspace/);
  assert.equal((await status()).sessionId, running.sessionId);
  assert.equal((await fetch(running.components[0].url)).status, 200);
  assert.equal(
    (await fetch(running.components[0].url + '__homehub_dev/status')).headers
      .get('content-type')
      ?.includes('application/json'),
    false,
  );
  assert.match((await cli('stop')).stdout, /DEV stopped/);
  assert.equal((await manager.exit).code, 0, manager.log());
  assert.equal((await status()).phase, 'stopped');
  await assert.rejects(fetch(running.components[0].url));
});

test(
  'A port collision leaves the existing listener untouched and releases the manager',
  { timeout: 45000 },
  async t => {
    const probe = await getPort();
    t.after(() => probe.close());
    const offset = String(probe.port - components.hub.port);
    const manager = start('hub', '--port-offset', offset, '--no-browser');
    assert.equal((await manager.exit).code, 1);
    assert.match(manager.log(), /already in use/);
    assert.equal((await status()).phase, 'stopped');
  },
);

test('Recover clears a disconnected session without signalling arbitrary processes', { timeout: 45000 }, async t => {
  const probe = await getPort();
  const offset = String(probe.port - components.hub.port);
  await probe.close();
  const manager = start('hub', '--port-offset', offset, '--no-browser');
  t.after(async () => {
    if (manager.child.exitCode === null && manager.child.signalCode === null) {
      manager.child.kill();
      await manager.exit;
    }
  });
  const session = await ready(manager);
  await assert.rejects(cli('recover'), /already owns this workspace/);
  manager.child.kill();
  await manager.exit;
  await assert.rejects(fetch(session.components[0].url));
  assert.equal((await status()).phase, 'recovery-required');
  const busy = createServer();
  await new Promise((resolve, reject) => busy.once('error', reject).listen(probe.port, '127.0.0.1', resolve));
  try {
    await assert.rejects(cli('recover'), /cannot verify release of port/);
    assert.equal((await status()).phase, 'recovery-required');
  } finally {
    await new Promise(resolve => busy.close(resolve));
  }
  assert.match((await cli('recover')).stdout, /cleared stale/);
  assert.equal((await status()).phase, 'stopped');
});

test('Shutdown retries only the resources that failed to confirm closure', async () => {
  const resources = ownedResources();
  const calls = [];
  resources.add('frontend', {
    async close() {
      calls.push('frontend');
    },
  });
  resources.add('backend', {
    async close() {
      calls.push('backend');
      if (calls.filter(label => label === 'backend').length === 1) throw new Error('Child did not exit');
    },
  });
  await assert.rejects(resources.close(), /shutdown incomplete/);
  assert.deepEqual(resources.pending(), ['backend']);
  await resources.close();
  assert.deepEqual(resources.pending(), []);
  assert.deepEqual(calls, ['frontend', 'backend', 'backend']);
});

test(
  'Windows PowerShell 5.1 decodes launcher paths on the Hebrew console code page',
  { skip: process.platform !== 'win32', timeout: 45000 },
  async t => {
    const scratch = await testWorkspace(t, 'dev-codepage');
    const workspace = join(scratch, 'בית-חכם');
    const profile = join(workspace, 'נתוני-מפתח');
    await mkdir(profile, { recursive: true });
    const files = [
      'config/apps.json',
      'scripts/dev/main.mts',
      'scripts/dev/config.mts',
      'scripts/dev/control.mts',
      'scripts/dev/resources.mts',
      'scripts/error-code.mts',
      'scripts/dev/workspaces.json',
      'platform/record.mts',
      'platform/runtime-contract.mts',
      'platform/schema-contract.mts',
      'apps/lighting/requirements.txt',
      'shared/python/local_home/pyproject.toml',
    ];
    await Promise.all(files.map(file => cp(join(root, file), join(workspace, file))));
    const script = join(workspace, 'probe.ps1');
    await writeFile(
      script,
      [
        "$ErrorActionPreference = 'Stop'",
        '[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(862)',
        "$launcher = Join-Path $PSScriptRoot 'scripts/dev/main.mts'",
        "$flags = @(if ($env:DEV_NODE_VERSION.StartsWith('22.')) { '--experimental-strip-types' })",
        '$plan = & $env:DEV_NODE @flags $launcher plan lighting --mode sandbox',
        "if ($LASTEXITCODE -or ($plan | ConvertFrom-Json).mode -cne 'sandbox') { throw 'Wrong plan' }",
        '$devProfile = & $env:DEV_NODE @flags $launcher python-home 3.14.10 $env:DEV_NODE',
        '$directory = ($devProfile | ConvertFrom-Json).directory',
        "if ($LASTEXITCODE -or !$directory.StartsWith($env:LOCALAPPDATA) -or ![IO.Directory]::Exists($directory)) { throw 'Wrong sandbox path' }",
      ].join('\r\n'),
    );
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    await run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      ...options,
      env: {
        ...process.env,
        LOCALAPPDATA: profile,
        HOMEHUB_DATA: '',
        HOMEHUB_INSTALL: '',
        HOMEHUB_REGISTRY: '',
        DEV_NODE: process.execPath,
        DEV_NODE_VERSION: process.versions.node,
      },
    });
  },
);

test(
  'The Windows DEV job closes a stubborn child and grandchild after manager EOF',
  { skip: process.platform !== 'win32', timeout: 45000 },
  async t => {
    const scratch = await testWorkspace(t, 'dev-job');
    const parent = join(scratch, 'parent script.cjs');
    const worker = join(scratch, 'worker script.cjs');
    await writeFile(
      worker,
      "require('node:http').createServer((_, res) => res.end('owned')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})",
    );
    await writeFile(
      parent,
      "require('node:child_process').spawn(process.execPath, [process.argv[2]], {stdio:['ignore','inherit','inherit']}); setInterval(()=>{},2000);",
    );
    const child = spawn(await windowsChildHost(), [process.execPath, parent, worker], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const done = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    });
    const [bytes] = await Promise.race([
      once(child.stdout, 'data'),
      done.then(([code]) => {
        throw new Error('DEV child host exited: ' + code);
      }),
    ]);
    const port = Number(bytes.toString().trim());
    assert.ok(Number.isInteger(port) && port >= 1024);
    const origin = 'http://127.0.0.1:' + port;
    assert.equal(await fetch(origin).then(res => res.text()), 'owned');
    child.stdin.end();
    assert.deepEqual(await done, [124, null]);
    await assert.rejects(fetch(origin));
  },
);

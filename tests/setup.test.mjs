import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const setup = process.argv[2];

test('self-contained Windows installer, silent launch, matching-build repair and uninstall', { timeout: 300000 }, async t => {
  assert.ok(setup, 'Pass the self-contained Setup executable');
  const scratch = fileURLToPath(new URL('../.test-state/', import.meta.url));
  await fs.mkdir(scratch, { recursive: true });
  const root = await fs.mkdtemp(join(scratch, 'setup-'));
  const install = join(root, 'install');
  const data = join(root, 'data');
  const windows = process.env.SystemRoot;
  const env = { ...process.env, HOMEHUB_INSTALL: install, HOMEHUB_DATA: data,
    PATH: [join(windows, 'System32'), join(windows, 'System32', 'WindowsPowerShell', 'v1.0'), windows].join(';') };
  const options = { env, windowsHide: true, cwd: root, timeout: 160000 };
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  await fs.mkdir(data);
  const marker = join(data, 'homehub.json');
  await fs.writeFile(marker, JSON.stringify({ ports: { hub: port } }));
  await fs.writeFile(join(data, 'backup-policy.json'), JSON.stringify({
    enabled: true, intervalHours: 24, keep: 2, minimumFreeMiB: 128,
  }));
  let installed = false;
  t.after(async () => {
    if (installed) await run(setup, ['--uninstall', '--quiet'], options).catch(() => {});
  });
  const operate = async (...args) => {
    try { await run(setup, args, options); }
    catch (error) {
      const detail = await fs.readFile(join(data, 'setup-error.log'), 'utf8').catch(() => '');
      throw new Error(error.message + detail, { cause: error });
    }
  };
  installed = true;
  await operate('--quiet', '--components=');
  await run(join(install, 'HomeHub.exe'), ['--check'], options);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/')).status, 200);
  const runtime = join(install, 'runtime', (await fs.readFile(join(install, 'platform.active'), 'utf8')).trim());
  const cli = async (...args) => JSON.parse((await run(join(runtime, 'node.exe'), ['--no-warnings', join(runtime, 'cli.mjs'), ...args], options)).stdout);
  const deadline = Date.now() + 25000;
  let automatic;
  while (!automatic && Date.now() < deadline) {
    automatic = (await cli('backups')).find(backup => backup.automatic);
    if (!automatic) await delay(300);
  }
  assert.ok(automatic, 'The enabled policy should create an initial data backup');
  const startup = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '. $env:HOMEHUB_COMMON_SCRIPT; ' +
    '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ' +
    "$modes=@('boot','personal'); $modes | ForEach-Object { $task=NewHomeHubStartupDefinition $_ $sid; " +
    '[string]$task.Principal.LogonType + ":" + [string]$task.Principal.RunLevel + ":" + $task.Triggers[0].CimClass.CimClassName }'],
  { ...options, env: { ...env, HOMEHUB_COMMON_SCRIPT: resolve(install, 'scripts/Common.ps1') } });
  assert.equal(startup.stdout.trim().replaceAll('\r', ''),
    'Password:Limited:MSFT_TaskBootTrigger\nInteractive:Limited:MSFT_TaskLogonTrigger');
  const pointer = join(data, 'state', 'hub.json');
  const before = JSON.parse(await fs.readFile(pointer, 'utf8'));
  const asset = join(install, 'releases', 'hub', before.active.buildId, 'frontend', 'home.js');
  const original = await fs.readFile(asset);
  await fs.appendFile(asset, '\n// damaged installation fixture');
  await operate('--quiet', '--repair', '--components=');
  assert.deepEqual(await fs.readFile(asset), original);
  assert.deepEqual(JSON.parse(await fs.readFile(pointer, 'utf8')), before);
  await run(join(install, 'HomeHub.exe'), ['--check'], options);
  await operate('--uninstall', '--quiet');
  installed = false;
  await assert.rejects(fs.access(install), { code: 'ENOENT' });
  assert.equal(JSON.parse(await fs.readFile(marker)).ports.hub, port);
});

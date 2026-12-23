import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { testWorkspace } from './workspace.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);
const local = 'http://127.0.0.1:38732/';
const site = 'https://home.example.test/';

test(
  "the launcher opens only this computer's HomeHub or the configured site, and the site only when it answers",
  { skip: process.platform !== 'win32', timeout: 180000 },
  async t => {
    const workspace = await testWorkspace(t, 'launcher');
    const platform = join(workspace, 'install', 'platform');
    await fs.mkdir(platform, { recursive: true });
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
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
        workspace,
      ],
      { windowsHide: true, timeout: 60000 },
    );
    await fs.copyFile(process.execPath, join(platform, 'node.exe'));
    // Stands in for Platform: the supervisor is running, and open-target answers what each case sets.
    await fs.writeFile(
      join(platform, 'cli.mjs'),
      `const [command] = process.argv.slice(2);
if (command === 'ping') console.log('{"supervisor":true}');
else if (command === 'open-target') process.stdout.write(process.env.HOMEHUB_TEST_OPEN_TARGET);
else process.exitCode = 2;
`,
    );
    const check = async reply => {
      const env = {
        ...process.env,
        HOMEHUB_INSTALL: join(workspace, 'install'),
        HOMEHUB_DATA: join(workspace, 'data'),
        HOMEHUB_TEST_OPEN_TARGET: typeof reply === 'string' ? reply : JSON.stringify(reply),
      };
      try {
        const { stdout, stderr } = await exec(join(workspace, 'HomeHub.exe'), ['--check'], {
          env,
          windowsHide: true,
          timeout: 30000,
        });
        return { code: 0, stdout, stderr };
      } catch (error) {
        if (typeof error.code !== 'number') throw error;
        return { code: error.code, stdout: error.stdout, stderr: error.stderr };
      }
    };
    const opens = url => ({ code: 0, stdout: url, stderr: '' });
    const refused = { code: 1, stdout: '', stderr: 'Invalid HomeHub address.' };

    assert.deepEqual(await check({ url: local, local, site: null, check: false }), opens(local));
    assert.deepEqual(await check({ url: local, local, site, check: true }), opens(local));
    // Pinned: the site opens without being checked.
    assert.deepEqual(await check({ url: site, local, site, check: false }), opens(site));
    // A site that does not answer (this name never resolves) leaves the shortcut on this computer.
    const nowhere = 'https://homehub-launcher-check.invalid/';
    const started = performance.now();
    assert.deepEqual(await check({ url: nowhere, local, site: nowhere, check: true }), opens(local));
    assert.ok(performance.now() - started < 20000);

    const cases = [
      'http://127.0.0.1:38732/',
      'null',
      '[]',
      '{',
      JSON.stringify({ url: local, local, site: null }),
      { url: local, local, site, check: 'true' },
      { url: 'file:///C:/Windows/System32/calc.exe', local, site, check: false },
      { url: 'calc.exe', local, site: null, check: false },
      { url: site, local, site: null, check: false },
      { url: 'https://other.example.test/', local, site, check: false },
      { url: 'http://127.0.0.2:38732/', local, site, check: false },
      ...[
        'http://home.example.test/',
        'https://home.example.test:8443/',
        'https://user@home.example.test/',
        'https://192.168.1.20/',
        'https://intranet/',
        'https://HOME.example.test/',
        'https://home.example.test',
        'https://home.example.test/x',
        'https://home.example.test/?x=1',
        'https://home.example.test/#x',
        1,
      ].map(value => ({ url: value, local, site: value, check: false })),
      ...[
        'http://localhost:38732/',
        'http://127.0.0.1/',
        'https://127.0.0.1:38732/',
        'http://127.0.0.1:38732/manage/',
        'http://127.0.0.1:38732',
        'http://127.0.0.2:38732/',
        null,
      ].map(value => ({ url: value, local: value, site, check: false })),
    ];
    for (const reply of cases) assert.deepEqual(await check(reply), refused, JSON.stringify(reply));
  },
);

test(
  'a HomeHub that does not start names the state of its host and the last host events',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async t => {
    const workspace = await testWorkspace(t, 'launcher-start');
    const platform = join(workspace, 'install', 'platform');
    const data = join(workspace, 'data');
    await fs.mkdir(platform, { recursive: true });
    await fs.mkdir(data);
    await fs.copyFile(process.execPath, join(platform, 'node.exe'));
    // Stands in for a Platform that never answers, with a host that gives up at once.
    await fs.writeFile(
      join(platform, 'cli.mjs'),
      `const [command] = process.argv.slice(2);
if (command === 'wait') await new Promise(resolve => setTimeout(resolve, 5000));
console.error('Timed out: ' + command);
process.exitCode = 1;
`,
    );
    await fs.writeFile(
      join(platform, 'Watch.ps1'),
      '[IO.File]::AppendAllText((Join-Path $env:HOMEHUB_DATA \'host.log\'), "Supervisor host exit 9`r`n")\nexit 7\n',
    );
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const { stdout } = await exec(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        '. $env:HOMEHUB_COMMON_SCRIPT; try { StartHomeHubSupervisor; "started" } catch { $_.Exception.Message }',
      ],
      {
        windowsHide: true,
        timeout: 50000,
        env: {
          ...process.env,
          HOMEHUB_INSTALL: join(workspace, 'install'),
          HOMEHUB_DATA: data,
          HOMEHUB_COMMON_SCRIPT: join(root, 'scripts/Common.ps1'),
        },
      },
    );
    assert.equal(
      stdout.trim(),
      'HomeHub wait failed. Timed out: wait The HomeHub host exited with code 7. Last host events: Supervisor host exit 9',
    );
  },
);

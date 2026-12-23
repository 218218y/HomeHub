import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';

const run = promisify(execFile);
const setup = process.argv[2] || process.env.HOMEHUB_SETUP_FIXTURE;
const archive = process.argv[3] || process.env.HOMEHUB_SETUP_ARCHIVE;
const publisherPin = process.argv[4] || process.env.HOMEHUB_SETUP_PUBLISHER;

test(
  'self-contained installer, local ZIP update, matching-build repair and offline uninstall',
  { timeout: 420000 },
  async t => {
    assert.ok(setup, 'Pass the self-contained Setup executable');
    let uninstall;
    const root = await testWorkspace(t, 'setup', () => uninstall?.());
    const install = join(root, 'install');
    const data = join(root, 'data');
    const windows = process.env.SystemRoot;
    const env = {
      ...process.env,
      HOMEHUB_INSTALL: install,
      HOMEHUB_DATA: data,
      PATH: [join(windows, 'System32'), join(windows, 'System32', 'WindowsPowerShell', 'v1.0'), windows].join(';'),
    };
    const options = { env, windowsHide: true, cwd: root, timeout: 160000 };
    const unrelated = join(root, 'unrelated-directory');
    await fs.mkdir(unrelated);
    await fs.writeFile(join(unrelated, 'keep.txt'), 'keep');
    await assert.rejects(
      run(setup, ['--uninstall', '--quiet'], {
        ...options,
        env: { ...env, HOMEHUB_INSTALL: unrelated },
      }),
    );
    assert.equal(await fs.readFile(join(unrelated, 'keep.txt'), 'utf8'), 'keep');
    const socket = createServer();
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.listen(0, '127.0.0.1', resolve);
    });
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    await fs.mkdir(data);
    if (publisherPin) await fs.writeFile(join(data, 'release-publisher.sha256'), publisherPin);
    const marker = join(data, 'homehub.json');
    await fs.writeFile(marker, JSON.stringify({ ports: { hub: port } }));
    await fs.writeFile(
      join(data, 'backup-policy.json'),
      JSON.stringify({
        enabled: true,
        intervalHours: 24,
        keep: 2,
        minimumFreeMiB: 128,
      }),
    );
    let installed = false;
    uninstall = async () => {
      if (installed) await run(setup, ['--uninstall', '--quiet'], options).catch(() => {});
    };
    const operate = async (...args) => {
      try {
        await run(setup, args, options);
      } catch (error) {
        const detail = await fs.readFile(join(data, 'setup-error.log'), 'utf8').catch(() => '');
        throw new Error(error.message + detail, { cause: error });
      }
    };
    // wait-exit ends when the supervisor closes its pipe. Its host, HomeHub-Job.exe,
    // runs from the same Platform folder and exits a moment later, and Windows
    // refuses to rename the folder until then. Setup waits for the host the same way.
    const programsExited = async directory => {
      const deadline = Date.now() + 20000;
      for (;;) {
        const { stdout } = await run(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '$folder = $env:HOMEHUB_TEST_FOLDER.TrimEnd([char]92) + [char]92; ' +
              '@(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) }).Count',
          ],
          { ...options, env: { ...env, HOMEHUB_TEST_FOLDER: directory } },
        );
        if (stdout.trim() === '0') return;
        assert.ok(Date.now() < deadline, 'A program from ' + directory + ' is still running');
        await delay(250);
      }
    };
    // The product allows a stopped folder the same five seconds (DirectoryReplacement.Move).
    // A folder that was still held names its holder, so a new cause does not hide here.
    const moveReleased = async (from, to) => {
      const started = performance.now();
      let holders;
      for (;;) {
        try {
          await fs.rename(from, to);
          break;
        } catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
          holders ??= run(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              resolve('tests/folder-holders.ps1'),
              '-Folder',
              from,
            ],
            options,
          ).then(
            ({ stdout }) => stdout.trim().split(/\r?\n/).join(', ') || 'released before it could be named',
            failure => 'unknown: ' + failure.message,
          );
          if (performance.now() - started >= 5000) {
            throw new Error(from + ' is still in use after five seconds by ' + (await holders), { cause: error });
          }
          await delay(100);
        }
      }
      const elapsed = Math.round(performance.now() - started);
      if (holders) t.diagnostic('The stopped Platform folder was in use for ' + elapsed + ' ms: ' + (await holders));
    };
    installed = true;
    await operate('--quiet', '--components=');
    await run(join(install, 'HomeHub.exe'), ['--check'], options);
    if (archive) {
      const updater = join(install, 'HomeHub-Updater.exe');
      const badArchive = join(root, 'invalid.zip');
      await fs.writeFile(badArchive, 'invalid');
      await fs.writeFile(badArchive + '.sha256', '0'.repeat(64));
      await assert.rejects(run(updater, ['--packages-zip', badArchive, 'hub'], options));
      assert.match(await fs.readFile(join(data, 'setup-error.log'), 'utf8'), /SHA-256 does not match/);
      await run(updater, ['--packages-zip', resolve(archive), 'hub'], options).catch(async error => {
        throw new Error(error.message + '\n' + (await fs.readFile(join(data, 'setup-error.log'), 'utf8')), {
          cause: error,
        });
      });
    }
    assert.equal((await fetch('http://127.0.0.1:' + port + '/')).status, 200);
    const runtime = join(install, 'runtime', (await fs.readFile(join(install, 'platform.active'), 'utf8')).trim());
    const cli = async (...args) =>
      JSON.parse(
        (await run(join(runtime, 'node.exe'), ['--no-warnings', join(runtime, 'cli.mjs'), ...args], options)).stdout,
      );
    const deadline = Date.now() + 25000;
    let automatic;
    while (!automatic && Date.now() < deadline) {
      automatic = (await cli('backups')).find(backup => backup.automatic);
      if (!automatic) await delay(300);
    }
    assert.ok(automatic, 'The enabled policy should create an initial data backup');
    const startup = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '. $env:HOMEHUB_COMMON_SCRIPT; ' +
          '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ' +
          '$boot=NewHomeHubStartupDefinition boot $sid; $personal=NewHomeHubStartupDefinition personal $sid; ' +
          '$good=GetHomeHubStartupAssessment $boot; $login=GetHomeHubStartupAssessment $personal; ' +
          "$boot.Actions[0].Arguments='--check'; $invalid=GetHomeHubStartupAssessment $boot; " +
          '@{ boot=$good; personal=$login; invalid=$invalid } | ConvertTo-Json -Compress',
      ],
      { ...options, env: { ...env, HOMEHUB_COMMON_SCRIPT: resolve(install, 'scripts/Common.ps1') } },
    );
    const tasks = JSON.parse(startup.stdout);
    assert.equal(tasks.boot.mode, 'boot');
    assert.equal(tasks.boot.bootConfigurationVerified, true);
    assert.equal(tasks.personal.mode, 'personal');
    assert.equal(tasks.personal.bootConfigurationVerified, false);
    assert.equal(tasks.invalid.mode, 'invalid');
    assert.equal(tasks.invalid.bootConfigurationVerified, false);
    assert.deepEqual(tasks.invalid.issues, ['launcherAction']);
    const pointer = join(data, 'state', 'hub.json');
    const before = JSON.parse(await fs.readFile(pointer, 'utf8'));
    const asset = join(install, 'releases', 'hub', before.active.buildId, 'frontend', 'home.js');
    const original = await fs.readFile(asset);
    await fs.appendFile(asset, '\n// damaged installation fixture');
    await operate('--quiet', '--repair', '--components=');
    assert.deepEqual(await fs.readFile(asset), original);
    assert.deepEqual(JSON.parse(await fs.readFile(pointer, 'utf8')), before);
    await run(join(install, 'HomeHub.exe'), ['--check'], options);
    const supervisor = join(runtime, 'supervisor.mjs');
    const healthy = await fs.readFile(supervisor);
    await cli('shutdown');
    await cli('wait-exit');
    await fs.rm(supervisor);
    await operate('--quiet', '--repair', '--components=');
    assert.deepEqual(await fs.readFile(supervisor), healthy);
    await run(join(install, 'HomeHub.exe'), ['--check'], options);
    await cli('shutdown');
    await cli('wait-exit');
    await programsExited(runtime);
    await moveReleased(runtime, runtime + '.replace-old');
    await fs.cp(runtime + '.replace-old', runtime + '.replace-new', { recursive: true });
    await run(join(install, 'HomeHub.exe'), ['--check'], options);
    assert.deepEqual(await fs.readFile(supervisor), healthy);
    await assert.rejects(fs.access(runtime + '.replace-new'), { code: 'ENOENT' });
    await cli('shutdown');
    await cli('wait-exit');
    await fs.rm(supervisor);
    await operate('--uninstall', '--quiet');
    installed = false;
    await assert.rejects(fs.access(install), { code: 'ENOENT' });
    assert.equal(JSON.parse(await fs.readFile(marker)).ports.hub, port);
  },
);

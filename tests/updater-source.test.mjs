import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';

const run = promisify(execFile);

test(
  'Manage forwards zero-argument status and preserves explicit operator arguments',
  {
    skip: process.platform !== 'win32',
    timeout: 60000,
  },
  async t => {
    const root = await testWorkspace(t, 'manage-arguments');
    const install = join(root, 'install'),
      runtime = join(install, 'platform');
    await fs.mkdir(runtime, { recursive: true });
    await fs.copyFile(process.execPath, join(runtime, 'node.exe'));
    await fs.writeFile(join(runtime, 'cli.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)));');
    const script = fileURLToPath(new URL('../scripts/Manage.ps1', import.meta.url));
    const common = fileURLToPath(new URL('../scripts/Common.ps1', import.meta.url));
    const probe = join(root, 'probe.ps1');
    // Invoke each real entry point in its own script scope under one Windows
    // PowerShell process. Concurrent build tests contend with each shell startup.
    await fs.writeFile(
      probe,
      `
$ErrorActionPreference = 'Stop'
& $env:HOMEHUB_TEST_MANAGE
& $env:HOMEHUB_TEST_MANAGE status
& $env:HOMEHUB_TEST_MANAGE operations fixture-id
. $env:HOMEHUB_TEST_COMMON
InvokeHomeHub 'fixture' @('', 'one two')
`,
    );
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', probe],
      {
        windowsHide: true,
        cwd: root,
        timeout: 45000,
        signal: t.signal,
        env: {
          ...process.env,
          HOMEHUB_INSTALL: install,
          HOMEHUB_DATA: join(root, 'data'),
          HOMEHUB_TEST_MANAGE: script,
          HOMEHUB_TEST_COMMON: common,
        },
      },
    );
    assert.deepEqual(
      stdout
        .trim()
        .split(/\r?\n/)
        .map(line => JSON.parse(line)),
      [['status'], ['status'], ['operations', 'fixture-id'], ['fixture', '', 'one two']],
    );
  },
);

test(
  'nested Windows builds retain the exclusive workspace dependency lock through every script scope',
  {
    skip: process.platform !== 'win32',
    timeout: 45000,
  },
  async t => {
    const root = await testWorkspace(t, 'build-web-lock');
    const options = {
      cwd: root,
      windowsHide: true,
      timeout: 35000,
      env: {
        ...process.env,
        HOMEHUB_TEST_WEB_LOCK: fileURLToPath(new URL('../scripts/WorkspaceWebAccess.ps1', import.meta.url)),
      },
    };
    const ps = (file, ...args) =>
      run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, file), ...args],
        options,
      );
    const acquire = `
$ErrorActionPreference = 'Stop'
. $env:HOMEHUB_TEST_WEB_LOCK
$homeHubWebAccess = Open-HomeHubWebAccess $PSScriptRoot
`;
    await fs.writeFile(
      join(root, 'contender.ps1'),
      `${acquire}
try { 'acquired' } finally { if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() } }
`,
    );
    await fs.writeFile(
      join(root, 'frontend.ps1'),
      `${acquire}
try {
    if (!$homeHubWebAccess -or $homeHubWebAccess.OwnsStream) { throw 'Expected an inherited frontend lease.' }
} finally { if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() } }
`,
    );
    await fs.writeFile(
      join(root, 'component.ps1'),
      `${acquire}
try {
    & "$PSScriptRoot/frontend.ps1"
    if (!$homeHubWebAccess -or !$homeHubWebAccess.Stream.CanWrite) { throw 'The frontend released the workspace.' }
} finally { if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() } }
`,
    );
    await fs.writeFile(
      join(root, 'distribution.ps1'),
      `${acquire}
try {
    & "$PSScriptRoot/component.ps1"
    $other = [Diagnostics.ProcessStartInfo]::new('powershell.exe',
        '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + "$PSScriptRoot/contender.ps1" + '"')
    $other.UseShellExecute = $false
    $other.CreateNoWindow = $true
    $other.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($other)
    try {
        $errorText = $process.StandardError.ReadToEnd()
        $process.WaitForExit()
        if ($process.ExitCode -eq 0 -or $errorText -notmatch 'already owns the workspace web dependencies') {
            throw 'The workspace was not locked against a separate process.'
        }
    } finally { $process.Dispose() }
    throw 'Simulated distribution failure'
} finally { if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() } }
`,
    );
    await assert.rejects(ps('distribution.ps1'), /Simulated distribution failure/);
    assert.equal((await ps('contender.ps1')).stdout.trim(), 'acquired');
  },
);

test(
  'platform builds reuse a verified installed Node and only cache verified downloads',
  {
    skip: process.platform !== 'win32',
    timeout: 90000,
  },
  async t => {
    const root = await testWorkspace(t, 'build-node');
    const scripts = join(root, 'scripts');
    const install = join(root, 'install');
    const toolPath = join(root, 'path');
    const cache = join(root, 'artifacts', 'build-tools');
    const version = '24.0.9000';
    const official = 'official binary fixture';
    const sha256 = createHash('sha256').update(official).digest('hex');
    await Promise.all([scripts, install, toolPath].map(folder => fs.mkdir(folder)));
    for (const name of [
      'Common.ps1',
      'Build-Tools.ps1',
      'Build.ps1',
      'Test-Evidence.ps1',
      'WorkspaceStorage.ps1',
      'WorkspaceWebAccess.ps1',
    ]) {
      await fs.copyFile(new URL(`../scripts/${name}`, import.meta.url), join(scripts, name));
    }
    const buildId = 'a'.repeat(32);
    const runtime = join(install, 'runtime', buildId);
    await fs.mkdir(runtime, { recursive: true });
    await fs.writeFile(join(install, 'platform.active'), buildId);
    await fs.writeFile(join(runtime, 'node.exe'), official);
    await fs.writeFile(join(toolPath, 'node.exe'), 'another binary');
    await fs.mkdir(join(root, 'config'));
    const registry = JSON.parse(await fs.readFile(new URL('../config/apps.json', import.meta.url), 'utf8'));
    registry.node = { version, sha256 };
    await fs.writeFile(join(root, 'config', 'apps.json'), JSON.stringify(registry));
    const system = join(process.env.SystemRoot, 'System32');
    const shell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // The search path is part of this fixture. Machine-installed runtimes
    // would add large executable hashes unrelated to the fake Node version.
    const env = {
      ...process.env,
      PATH: toolPath + ';' + system,
      TEMP: root,
      HOMEHUB_INSTALL: install,
      HOMEHUB_DATA: join(root, 'data'),
      HOMEHUB_NODE_BINARY: join(toolPath, 'node.exe'),
    };
    const ps = (...args) =>
      run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], {
        cwd: root,
        env,
        windowsHide: true,
        timeout: 30000,
      });
    for (const component of ['platform', 'camera']) {
      await assert.rejects(
        ps('-File', join(scripts, 'Build.ps1'), '-Component', component, '-NodeBinary', env.HOMEHUB_NODE_BINARY),
        /-NodeBinary must point to the official Windows x64 Node\.js/,
      );
    }
    const selector = join(scripts, 'select-node.ps1');
    await fs.writeFile(
      selector,
      `
param([switch]$CorruptDownload)
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/Build-Tools.ps1"
function curl.exe {
    if ($args[-1] -ne 'https://nodejs.org/dist/v${version}/win-x64/node.exe') { throw 'Unexpected Node.js URL.' }
    $destination = $args[([Array]::IndexOf($args, '--output') + 1)]
    $bytes = if ($CorruptDownload) { 'corrupt download' } else { '${official}' }
    [IO.File]::WriteAllText($destination, $bytes)
    $global:LASTEXITCODE = 0
}
$resolved = Resolve-PinnedBuildNode (ReadHomeHubRegistry).node -InstalledNode $Node
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($resolved))
`,
    );
    const resolve = async (...args) => {
      const { stdout } = await ps('-File', selector, ...args);
      return Buffer.from(stdout.trim().split(/\r?\n/).at(-1), 'base64').toString('utf8');
    };
    assert.equal(await resolve(), join(runtime, 'node.exe'));
    await fs.unlink(join(runtime, 'node.exe'));
    await fs.mkdir(cache, { recursive: true });
    const cached = join(cache, `node-${version}.exe`);
    await fs.writeFile(cached, 'invalid old cache');
    await assert.rejects(ps('-File', selector, '-CorruptDownload'), /does not match the pinned SHA-256/);
    assert.deepEqual(await fs.readdir(cache), [`node-${version}.exe`]);
    assert.equal(await fs.readFile(cached, 'utf8'), 'invalid old cache');
    assert.equal(await resolve(), cached);
    assert.equal(await fs.readFile(cached, 'utf8'), official);
    assert.equal(await resolve('-CorruptDownload'), cached);
  },
);

test(
  'pinned build downloads resume safely and publish only verified cache entries',
  {
    skip: process.platform !== 'win32',
    timeout: 90000,
  },
  async t => {
    const scratch = await testWorkspace(t, 'pinned-download');
    const root = join(scratch, 'בדיקת הורדה');
    await fs.mkdir(root);
    const scripts = join(root, 'scripts');
    const cache = join(root, 'artifacts', 'build-tools');
    await fs.mkdir(scripts);
    for (const name of ['Common.ps1', 'Build-Tools.ps1', 'Build.ps1']) {
      await fs.copyFile(new URL(`../scripts/${name}`, import.meta.url), join(scripts, name));
    }
    const official = 'verified fixture content';
    const digest = createHash('sha256').update(official).digest('hex');
    const fixture = join(scripts, 'download-fixture.ps1');
    const report = join(scripts, 'download-result.json');
    await fs.writeFile(
      fixture,
      `
param([string]$Mode)
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/Build-Tools.ps1"
$script:attempt = 0
function Start-Sleep { } # No network or real retry delay in the fixture.
function curl.exe {
    $script:attempt++
    $url = $args[-1]
    $destination = $args[([Array]::IndexOf($args, '--output') + 1)]
    $resume = $args -contains '--continue-at'
    if ($url -eq 'https://mirror.invalid/fixture.7z') {
        if ($Mode -ne 'mirror' -or $script:attempt -ne 4 -or $resume -or [IO.File]::Exists($destination)) {
            throw 'The mirror must start clean after the primary fails.'
        }
        [IO.File]::WriteAllText($destination, '${official}')
        $global:LASTEXITCODE = 0
        return
    }
    if ($url -ne 'https://example.invalid/fixture.7z') { throw 'Unexpected URL.' }
    if ($Mode -eq 'cache') { throw 'A verified cache must not access the network.' }
    if ($Mode -eq 'bad') {
        [IO.File]::WriteAllText($destination, 'invalid fixture')
        $global:LASTEXITCODE = 0
        return
    }
    if ($Mode -in @('fail', 'mirror')) {
        [IO.File]::WriteAllText($destination, 'partial')
        $global:LASTEXITCODE = 28
        return
    }
    if ($script:attempt -eq 1) {
        if ($resume -or [IO.File]::Exists($destination)) { throw 'First transfer must start clean.' }
        [IO.File]::WriteAllText($destination, 'verified ')
        $global:LASTEXITCODE = 28
        return
    }
    if ($script:attempt -eq 2) {
        if (!$resume -or [IO.File]::ReadAllText($destination) -ne 'verified ') { throw 'Retry lost the partial bytes.' }
        if ($Mode -eq 'range') { $global:LASTEXITCODE = 33; return }
        $suffix = if ($Mode -eq 'wrong-resume') { 'wrong bytes' } else { 'fixture content' }
        [IO.File]::AppendAllText($destination, $suffix)
        $global:LASTEXITCODE = 0
        return
    }
    if ($script:attempt -ne 3 -or $resume -or [IO.File]::Exists($destination)) { throw 'Fallback must start clean.' }
    [IO.File]::WriteAllText($destination, '${official}')
    $global:LASTEXITCODE = 0
}
# Capture the original exception, not PowerShell's width-dependent console
# rendering. Use a UTF-8 file for both results so Unicode paths survive too.
$report = Join-Path $PSScriptRoot 'download-result.json'
try {
    $urls = @('https://example.invalid/fixture.7z')
    if ($Mode -in @('mirror', 'bad')) { $urls += 'https://mirror.invalid/fixture.7z' }
    $resolved = Resolve-PinnedDownload 'fixture.7z' $urls '${digest}' 'HOMEHUB_FFPROBE_ARCHIVE'
} catch {
    $result = @{ status = 'error'; message = $_.Exception.Message; attempts = $script:attempt }
    [IO.File]::WriteAllText($report, ($result | ConvertTo-Json -Compress))
    throw
}
$result = @{ status = 'success'; path = $resolved; attempts = $script:attempt }
[IO.File]::WriteAllText($report, ($result | ConvertTo-Json -Compress))
`,
    );
    const env = { ...process.env, HOMEHUB_INSTALL: join(root, 'installed'), HOMEHUB_DATA: join(root, 'data') };
    const shells = ['powershell.exe'];
    try {
      await run('where.exe', ['pwsh.exe'], { windowsHide: true });
      shells.push('pwsh.exe');
    } catch (error) {
      if (error.code !== 1) throw error;
    }
    const cached = join(cache, 'fixture.7z');
    for (const shell of shells) {
      const invoke = async mode => {
        // A failed launch or missing report must never reuse an earlier result.
        await fs.rm(report, { force: true });
        return run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixture, mode], {
          cwd: root,
          env,
          windowsHide: true,
          timeout: 15000,
        });
      };
      const readReport = async () => JSON.parse(await fs.readFile(report, 'utf8'));
      const verify = async (mode, attempts) => {
        await invoke(mode);
        assert.deepEqual(await readReport(), { status: 'success', path: cached, attempts });
        assert.equal(await fs.readFile(cached, 'utf8'), official);
        assert.deepEqual(await fs.readdir(cache), ['fixture.7z']);
      };
      for (const [mode, attempts] of [
        ['resume', 2],
        ['range', 3],
        ['wrong-resume', 3],
        ['mirror', 4],
      ]) {
        await fs.rm(cached, { force: true });
        await verify(mode, attempts);
        await verify('cache', 0);
      }
      // A corrupted cache never becomes trusted just because it exists.
      await fs.writeFile(cached, 'old invalid cache');
      for (const [mode, attempts, message] of [
        ['bad', 1, `Downloaded fixture.7z does not match the pinned SHA-256 (${digest}).`],
        [
          'fail',
          3,
          'Could not download pinned fixture.7z from https://example.invalid/fixture.7z (curl exit 28). Set HOMEHUB_FFPROBE_ARCHIVE to a verified local copy.',
        ],
      ]) {
        await assert.rejects(invoke(mode), { code: 1 });
        assert.deepEqual(await readReport(), { status: 'error', message, attempts });
        assert.equal(await fs.readFile(cached, 'utf8'), 'old invalid cache');
        assert.deepEqual(await fs.readdir(cache), ['fixture.7z']);
      }
      await verify('resume', 2);
    }
  },
);

test(
  'Node test output preserves Unicode on a legacy Windows console code page',
  {
    skip: process.platform !== 'win32',
    timeout: 30000,
  },
  async t => {
    const root = await testWorkspace(t, 'test-output');
    await fs.writeFile(join(root, 'fixture.test.mjs'), `import test from 'node:test'; test('בדיקה', () => {});`);
    const script = join(root, 'report.ps1');
    await fs.writeFile(
      script,
      `
$ErrorActionPreference = 'Stop'
. $env:HOMEHUB_TEST_REPORTER
$env:NODE_TEST_CONTEXT = $null
$original = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437)
    $arguments = @(Get-HomeHubTestReporter "$PSScriptRoot/results.json") + "$PSScriptRoot/fixture.test.mjs"
    $output = @(Invoke-HomeHubNodeTests $env:HOMEHUB_TEST_NODE $arguments)
    if ($LASTEXITCODE -or !($output -like "*$([string][char]0x2714)*")) { throw 'Node test output lost the check mark.' }
    if ([Console]::OutputEncoding.CodePage -ne 437) { throw 'The console code page changed.' }
} finally { [Console]::OutputEncoding = $original }
`,
    );
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      cwd: root,
      windowsHide: true,
      env: {
        ...process.env,
        HOMEHUB_TEST_NODE: process.execPath,
        HOMEHUB_TEST_REPORTER: fileURLToPath(new URL('../scripts/Test-Evidence.ps1', import.meta.url)),
      },
    });
    const report = JSON.parse(await fs.readFile(join(root, 'results.json'), 'utf8'));
    assert.equal(report.success, true);
    assert.equal(report.passed[0][1], 'בדיקה');
  },
);

test(
  'changed updates compare committed source with each installed build',
  {
    skip: process.platform !== 'win32',
    timeout: 60000,
  },
  async t => {
    const root = await testWorkspace(t, 'maintenance');
    const install = join(root, 'install');
    const data = join(root, 'data');
    const options = {
      cwd: root,
      env: { ...process.env, HOMEHUB_INSTALL: install, HOMEHUB_DATA: data },
      windowsHide: true,
      signal: t.signal,
      timeout: 45000,
    };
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
    const shared = 'shared/python/local_home/source.py';
    await file(join(root, shared), 'value = 1\n');
    const commit = async message => {
      await git('add', '.');
      await git(
        '-c',
        'user.name=HomeHub Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--no-verify',
        '-m',
        message,
      );
      return git('rev-parse', 'HEAD');
    };
    const previous = await commit('initial source');
    await file(join(root, shared), 'value = 2\n');
    const current = await commit('change shared scheduler');
    const buildId = 'a'.repeat(32);
    await file(join(install, 'platform.active'), buildId);
    await file(join(install, 'runtime', buildId, 'release.json'), JSON.stringify({ commit: current, dirty: false }));
    for (const [id, revision] of [
      ['climate', previous],
      ['lighting', current],
      ['switcher', previous],
    ]) {
      await file(join(data, 'state', id + '.json'), JSON.stringify({ active: { buildId } }));
      await file(
        join(install, 'releases', id, buildId, 'release.json'),
        JSON.stringify({ commit: revision, dirty: false }),
      );
    }

    // Run each scenario through the real entry script in a fresh script scope,
    // not a fresh PowerShell process. On a desktop the cumulative cost of 27
    // shell launches can exhaust this test's entire 60-second budget. Keep the
    // fixture driver and plan under the ignored install directory, so they do
    // not appear in git's list of changed source files.
    const driver = join(install, 'affected-scenarios.ps1');
    const plan = join(install, 'affected-scenarios.json');
    await file(
      driver,
      `
param([string]$Plan)
$ErrorActionPreference = 'Stop'
$fixtureRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $fixtureRoot 'scripts/Get-Affected.ps1'
$utf8 = [Text.UTF8Encoding]::new($false)
$cases = (Get-Content -LiteralPath $Plan -Raw -Encoding UTF8 | ConvertFrom-Json).cases
foreach ($scenario in $cases) {
    Write-Output ('START ' + $scenario.name)
    $restore = [Collections.Generic.List[object]]::new()
    try {
        foreach ($change in $scenario.files) {
            $path = Join-Path $fixtureRoot $change.path
            $exists = [IO.File]::Exists($path)
            $bytes = $null
            if ($exists) { $bytes = [IO.File]::ReadAllBytes($path) }
            $restore.Add(@{ path = $path; exists = $exists; bytes = $bytes })
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
            [IO.File]::WriteAllText($path, [string]$change.contents, $utf8)
        }
        $affected = @(if ($scenario.againstInstalled) { & $entry -AgainstInstalled }
                      else { & $entry -Since ([string]$scenario.since) })
    } catch {
        throw "Affected scenario '$($scenario.name)' failed: $($_.Exception.Message)"
    } finally {
        for ($i = $restore.Count - 1; $i -ge 0; $i--) {
            $saved = $restore[$i]
            if ($saved.exists) { [IO.File]::WriteAllBytes($saved.path, $saved.bytes) }
            else { [IO.File]::Delete($saved.path) }
        }
    }
    Write-Output ('RESULT ' + (@{ name = $scenario.name; affected = @($affected) } | ConvertTo-Json -Compress -Depth 4))
}
`,
    );
    async function verifyScenarios(cases) {
      await file(plan, JSON.stringify({ cases: cases.map(({ expected, ...request }) => request) }));
      let stdout;
      try {
        ({ stdout } = await run(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driver, '-Plan', plan],
          options,
        ));
      } catch (error) {
        // The last START identifies the scenario still running, even when the
        // child hits its own process deadline rather than returning a result.
        throw new Error(
          `Affected scenario batch failed: ${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`,
          { cause: error },
        );
      }
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, cases.length * 2, `Incomplete or unexpected scenario output:\n${stdout}`);
      for (const [index, { name, expected }] of cases.entries()) {
        assert.equal(lines[index * 2], `START ${name}`);
        const result = lines[index * 2 + 1];
        assert.ok(result.startsWith('RESULT '), `Missing result for ${name}: ${result}`);
        assert.deepEqual(JSON.parse(result.slice(7)), { name, affected: expected }, `Affected components for ${name}`);
      }
    }
    const scenario = (name, expected, files = [], since = current) => ({ name, expected, files, since });
    const change = (path, contents = 'fixture') => ({ path, contents });
    const changed = (path, expected, contents) => scenario(path, expected, [change(path, contents)]);
    const all = ['platform', 'hub', 'camera', 'dreame', 'climate', 'lighting', 'switcher', 'aircare'];
    await verifyScenarios([
      { name: 'installed revisions', expected: ['climate', 'switcher'], files: [], againstInstalled: true },
      scenario('previous revision', ['climate', 'lighting', 'switcher', 'aircare'], [], previous),
      scenario('current revision', []),
      changed('apps/camera/build/config-check/main.go', ['platform', 'camera'], 'package main\n'),
      changed('apps/camera/build/internal/configprofile/config.go', ['platform', 'camera'], 'package configprofile\n'),
      changed(
        'apps/camera/build/Get-GoModuleDirectory.ps1',
        ['platform', 'camera'],
        'function Get-GoModuleDirectory {}',
      ),
      changed('scripts/Assert-FFprobe.ps1', ['platform'], '# smoke check'),
      changed('shared/node/camera-persistence.mts', ['platform', 'hub', 'camera'], 'export {};'),
      // Including the files that the pages reach only through another shared file.
      ...['device-client.ts', 'usePageRole.ts', 'polling.mts', 'view-only-note.css'].map(path =>
        changed(`shared/ui/react/${path}`, all),
      ),
      changed('shared/ui/bounded-json.js', all),
      changed('shared/ui/talk-microphone.js', ['platform', 'hub', 'camera', 'dreame']),
      changed('shared/ui/package.json', all, '{"private":true}'),
      changed('package-lock.json', all, '{}'),
      changed('tsconfig.base.json', all, '{}'),
      changed('platform/gateway-page.mts', ['platform']),
      changed('platform/upstream-websocket.mts', ['platform', 'hub'], 'export {};'),
      changed('shared/node/managed-http.mts', ['hub', 'camera'], 'export {};'),
      changed('shared/node/request-log.mts', ['platform', 'hub', 'camera'], 'export {};'),
      changed('shared/node/atomic-json.mts', ['platform', 'hub', 'camera'], 'export {};'),
      changed('platform/rpc.mts', ['platform', 'hub'], 'export {};'),
      changed('platform/record.mts', ['platform', 'hub'], 'export {};'),
      changed('hub/build-gateway.mts', ['platform', 'hub'], 'export {};'),
      ...[
        'react/HomeShortcuts.tsx',
        'react/home-shortcuts.css',
        'react/FloatingNotice.tsx',
        'home-shortcuts.js',
        'pointer-reorder.js',
        'floating-notice.css',
      ].map(path => changed(`shared/ui/${path}`, all)),
      changed('scripts/cloud-web-artifact.mts', ['platform'], 'export {};'),
      ...[
        'scripts/gateway-config.mts',
        'scripts/configure-tailnet.mts',
        'scripts/tailnet-setup.mts',
        'config/gateways.example.json',
        'scripts/Configure-Tailnet.bat',
        'scripts/Setup-Tailnet.bat',
      ].map(path => changed(path, ['platform'])),
      changed('scripts/build-device-web.mts', ['camera', 'lighting', 'switcher', 'aircare'], 'export {};'),
      // Platform embeds the Gateway dashboard and its shared UI dependencies.
      changed('hub/frontend/gateway-home.tsx', ['platform', 'hub'], 'export {};'),
    ]);
    // Verify cleanup before committing a different registry. Otherwise leftover
    // fixture files could accidentally become part of the comparison baseline.
    assert.equal(await git('status', '--porcelain'), '');
    const configPath = join(root, 'config', 'apps.json');
    const registry = JSON.parse(await fs.readFile(configPath, 'utf8'));
    registry.apps['fixture-device'] = { ...registry.apps.lighting };
    registry.ports['fixture-device'] = 40121;
    await file(configPath, JSON.stringify(registry));
    const withFixture = await commit('register a synthetic component');
    const fixture = change('apps/fixture-device/application.py', 'VERSION = "1.0.0"\n');
    await verifyScenarios([
      scenario('registered component', ['fixture-device'], [fixture], withFixture),
      scenario(
        'registered Python dependency',
        ['climate', 'lighting', 'switcher', 'aircare', 'fixture-device'],
        [fixture, change(shared, 'value = 3\n')],
        withFixture,
      ),
    ]);
    assert.equal(await git('status', '--porcelain'), '');
  },
);

test(
  'update builds reuse passing CI only for a clean source snapshot',
  { skip: process.platform !== 'win32', timeout: 60_000 },
  async t => {
    const root = await testWorkspace(t, 'update-build-ci');
    const write = async (path, contents = '') => {
      const file = join(root, path);
      await fs.mkdir(dirname(file), { recursive: true });
      await fs.writeFile(file, contents);
    };
    await write('scripts/Build.ps1', await fs.readFile(new URL('../scripts/Build.ps1', import.meta.url)));
    await write(
      'scripts/WorkspaceWebAccess.ps1',
      await fs.readFile(new URL('../scripts/WorkspaceWebAccess.ps1', import.meta.url)),
    );
    await write(
      'scripts/Common.ps1',
      `
function ReadHomeHubRegistry { @{apps = [pscustomobject]@{hub = @{adapter='node'}}} }
function FileDigest([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Path))).Replace('-', '') }
    finally { $sha.Dispose() }
}
function OpenHomeHubArtifacts([switch]$Write) {}
`,
    );
    await write(
      'scripts/WorkspaceStorage.ps1',
      `
function Clear-WorkspaceBuildStages([string]$Pattern, [datetime]$Before, [switch]$Apply) {}
function Clear-ComponentArtifacts([string]$Id, [switch]$Apply) {}
function Remove-WorkspaceEntry($Item, [switch]$Apply) {}
`,
    );
    await write('scripts/Build-Tools.ps1');
    await write('scripts/Test-Evidence.ps1');
    await write(
      'scripts/Test.ps1',
      `
param($Component, $NodeBinary, $HubOutputDirectory, [switch]$BuildOnly)
if ($Component -ne 'hub') { throw 'Unexpected component' }
[IO.File]::WriteAllText("$HubOutputDirectory/mode", $(if ($BuildOnly) { 'ci' } else { 'local' }))
`,
    );
    await write(
      'platform/build-evidence.mts',
      `
import { appendFileSync } from 'node:fs';
if (process.argv[2] === '--source') {
  console.log(JSON.stringify({ commit: 'b'.repeat(40), dirty: process.env.UPDATE_TEST_CASE === 'dirty' }));
} else if (process.argv[2] === '--find-update-ci') {
  appendFileSync('lookups.txt', process.env.UPDATE_TEST_CASE + '\\n');
  console.log(JSON.stringify(process.env.UPDATE_TEST_CASE === 'passed' ? { headSha: process.argv[3] } : null));
} else throw new Error('Unexpected evidence command');
`,
    );
    await write(
      'platform/seal-build.mts',
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const target = process.argv[5];
const mode = readFileSync(join(target, 'frontend', 'mode'), 'utf8');
const receipt = existsSync(join(target, 'update-ci.json'));
if (receipt !== (mode === 'ci') || receipt !== process.argv.includes('--update-ci')) throw new Error('Evidence and build mode disagree');
writeFileSync(join(target, 'release.json'), JSON.stringify({ mode }));
`,
    );
    for (const file of [
      'hub/server.mjs',
      'hub/server.mts',
      'hub/shortcut-http.mts',
      'platform/rpc.mts',
      'platform/record.mts',
      'platform/upstream-websocket.mts',
      ...['camera-inventory.js', 'camera-http.js'].map(name => 'apps/camera/public/' + name),
      ...[
        'native-shortcut-contract.mts',
        'dreame-shortcut-contract.mts',
        'camera-shortcut-contract.mts',
        'index.html',
      ].map(name => 'hub/frontend/' + name),
      ...[
        'homehub.webmanifest',
        'homehub-192.png',
        'homehub-512.png',
        'base.css',
        'camera-archive.css',
        'theme.js',
        'icons.svg',
        'favicon.svg',
        'presentation.css',
        'presentation.js',
        'heebo-hebrew.woff2',
        'heebo-latin.woff2',
        'floating-notice.css',
        'bounded-json.js',
        'talk-capture.js',
      ].map(name => 'shared/ui/' + name),
      'shared/licenses/Heebo-OFL.txt',
      'shared/node/managed-http.mts',
      'shared/node/request-log.mts',
      'config/apps.json',
    ])
      await write(file);
    await write(
      'verify.ps1',
      `
$ErrorActionPreference = 'Stop'
foreach ($case in 'passed','missing','dirty') {
    $env:UPDATE_TEST_CASE = $case
    & "$PSScriptRoot/scripts/Build.ps1" -Component hub -NodeBinary $env:UPDATE_TEST_NODE -UsePassedCI
    $package = [IO.File]::ReadAllText("$PSScriptRoot/artifacts/hub.latest").Trim()
    $manifest = Get-Content -LiteralPath "$PSScriptRoot/artifacts/$package/release.json" -Raw | ConvertFrom-Json
    Write-Output "$case=$($manifest.mode)"
}
`,
    );
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'verify.ps1')],
      {
        cwd: root,
        env: { ...process.env, UPDATE_TEST_NODE: process.execPath, HOMEHUB_FRESH_BUILD: '0' },
        timeout: 45_000,
        windowsHide: true,
        signal: t.signal,
      },
    );
    assert.deepEqual(stdout.match(/^(?:passed|missing|dirty)=\w+/gm), ['passed=ci', 'missing=local', 'dirty=local']);
    assert.equal(await fs.readFile(join(root, 'lookups.txt'), 'utf8'), 'passed\nmissing\n');
  },
);

test(
  'update menu resolves numbers and names through the same component selection',
  {
    skip: process.platform !== 'win32',
    timeout: 120000,
  },
  async t => {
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
    await fs.copyFile(
      new URL('../scripts/WorkspaceWebAccess.ps1', import.meta.url),
      join(scripts, 'WorkspaceWebAccess.ps1'),
    );
    await fs.copyFile(new URL('../Update.cmd', import.meta.url), join(root, 'Update.cmd'));
    // Exercise the real entry script and its selection/dispatch without a real installation or build.
    await fs.writeFile(
      join(scripts, 'Common.ps1'),
      `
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
`,
    );
    await fs.writeFile(
      join(scripts, 'Build.ps1'),
      `param([string[]]$Component, [switch]$UsePassedCI)
if (!$UsePassedCI) { throw 'Update must opt into CI verification.' }
Add-Content -LiteralPath "$PSScriptRoot/../builds.txt" -Value ($Component -join ',')
`,
    );
    await fs.writeFile(
      join(scripts, 'Get-Affected.ps1'),
      `param([string]$Since, [switch]$AgainstInstalled)
$mode = if ($AgainstInstalled) { 'AgainstInstalled' } else { "Since:$Since" }
Set-Content -LiteralPath "$PSScriptRoot/../comparison.txt" -Value $mode
if ($Since -ne 'none') { 'camera' }
`,
    );
    await fs.writeFile(
      join(scripts, 'menu-cases.ps1'),
      `
$ErrorActionPreference = 'Stop'
function Read-Host([string]$Prompt) {
    Write-Host ($Prompt + ": " + $scenario.selection)
    [string]$scenario.selection
}
$comparisonPath = Join-Path $PSScriptRoot '../comparison.txt'
$scenarios = Get-Content -LiteralPath "$PSScriptRoot/menu-cases.json" -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($scenario in $scenarios) {
    $parameters = @{ PackagesOnly = [bool]$scenario.packagesOnly }
    if (!$scenario.interactive) { $parameters.Component = [string]$scenario.selection }
    if ($null -ne $scenario.since) { $parameters.Since = [string]$scenario.since }
    $result = @{ stdout = ''; error = $null }
    try {
        $result.stdout = (& "$PSScriptRoot/Update.ps1" @parameters 6>&1 | ForEach-Object { [string]$_ }) -join [Environment]::NewLine
    } catch { $result.error = $_.Exception.Message }
    if (Test-Path -LiteralPath $comparisonPath) { $result.comparison = (Get-Content -LiteralPath $comparisonPath -Raw).Trim() }
    ConvertTo-Json -InputObject $result -Compress
}
`,
    );
    await fs.writeFile(join(root, 'platform.active'), 'fixture');
    await fs.mkdir(join(root, 'data', 'state'), { recursive: true });
    async function register(id) {
      await fs.writeFile(join(root, 'data', 'state', id + '.json'), '{}');
      const folder = join(root, 'packages', id);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(join(folder, 'release.json'), '{}');
    }
    for (const id of ['platform', ...ids]) await register(id);
    const options = { cwd: root, windowsHide: true, timeout: 45000, signal: t.signal };
    async function batch(scenarios) {
      await fs.writeFile(join(scripts, 'menu-cases.json'), JSON.stringify(scenarios));
      const { stdout } = await run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, 'menu-cases.ps1')],
        options,
      );
      const results = stdout
        .trim()
        .split(/\r?\n/)
        .map(line => JSON.parse(line));
      assert.equal(results.length, scenarios.length);
      return results;
    }
    function selected({ stdout, error }) {
      assert.ok(error == null, error);
      return JSON.parse(stdout.trim().split(/\r?\n/).at(-1)).components.map(x => {
        assert.equal(x.result, 'updated');
        return x.id;
      });
    }
    const number = name => String(choices.indexOf(name) + 1);
    const interactive = (selection, packagesOnly = false) => ({ selection, interactive: true, packagesOnly });
    const [menu, named, all, platform, installed, revision, numbered, none, ...perApp] = await batch([
      interactive('3'),
      interactive('  CAMERA  '),
      interactive('1'),
      { selection: number('platform') },
      interactive(number('changed')),
      { selection: 'changed', since: 'fixture-revision' },
      { selection: number('changed'), since: 'fixture-revision' },
      { selection: 'changed', since: 'none' },
      ...ids.map(id => ({ selection: number(id), packagesOnly: true })),
    ]);
    assert.deepEqual(selected(menu), ['camera']);
    assert.deepEqual(
      [...menu.stdout.matchAll(/^\s*(\d+)\. ([a-z][a-z0-9-]*)\b/gm)].map(m => [Number(m[1]), m[2]]),
      choices.map((name, i) => [i + 1, name]),
    );
    assert.deepEqual(selected(named), ['camera']);
    assert.deepEqual(selected(all), ['platform', ...ids]);
    assert.deepEqual(
      perApp.map(selected),
      ids.map(id => [id]),
    );
    assert.deepEqual(selected(platform), ['platform']);
    assert.deepEqual(selected(installed), ['camera']);
    assert.equal(installed.comparison, 'AgainstInstalled');
    for (const result of [revision, numbered]) {
      assert.deepEqual(selected(result), ['camera']);
      assert.equal(result.comparison, 'Since:fixture-revision');
    }
    assert.equal(none.error, null);
    assert.match(none.stdout, /No affected components\./);
    assert.deepEqual(selected(await run('cmd.exe', ['/d', '/c', 'Update.cmd', '3'], options)), ['camera']);
    const builds = await fs.readFile(join(root, 'builds.txt'), 'utf8');
    assert.deepEqual(builds.trim().split(/\r?\n/), [
      'camera',
      'camera',
      ['platform', ...ids].join(','),
      'platform',
      'camera',
      'camera',
      'camera',
      'camera',
    ]);
    const invalid = ['0', String(choices.length + 1), '999999999999999999999', '-1', '3.5', 'unknown', ' '];
    const rejected = await batch([
      ...invalid.map(value => interactive(value)),
      { selection: 'changed', packagesOnly: true },
      interactive(number('changed'), true),
    ]);
    for (const result of rejected.slice(0, invalid.length)) {
      assert.match(result.error, /Invalid component number|Unknown component/);
    }
    for (const result of rejected.slice(invalid.length)) {
      assert.match(result.error, /requires the development checkout/);
    }
    assert.equal(await fs.readFile(join(root, 'builds.txt'), 'utf8'), builds);
    await fs.unlink(join(root, 'data', 'state', 'camera.json'));
    const [missing] = await batch([{ selection: '3', packagesOnly: true }]);
    assert.match(missing.error, /Install camera before updating it/);
    await register('camera');
    const fixture = 'fixture-device';
    registry.apps[fixture] = { ...registry.apps.lighting };
    await fs.writeFile(join(config, 'apps.json'), JSON.stringify(registry));
    await register(fixture);
    const [registered, extendedChanged] = await batch([
      interactive(String(ids.length + 2)),
      interactive(String(choices.length + 1)),
    ]);
    assert.deepEqual(selected(registered), [fixture]);
    assert.deepEqual(selected(extendedChanged), ['camera']);
    await fs.unlink(join(scripts, 'Get-Affected.ps1'));
    const [packagedMenu, packagedChanged] = await batch([interactive('3'), { selection: String(choices.length + 1) }]);
    assert.match(packagedMenu.stdout, /changed - Unavailable/);
    assert.deepEqual(selected(packagedMenu), ['camera']);
    assert.match(packagedChanged.error, /requires the development checkout/);
  },
);

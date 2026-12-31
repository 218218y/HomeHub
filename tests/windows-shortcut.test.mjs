import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

test(
  'A pinned copy of the shortcut keeps its icon when the version it came from is removed',
  { skip: process.platform !== 'win32' },
  async t => {
    // Windows writes the long form of a path into a shortcut.
    const root = await realpath(await mkdtemp(join(tmpdir(), 'homehub-shortcut-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const install = join(root, 'install');
    const [desktop, start] = [join(root, 'desktop'), join(root, 'start')];
    await Promise.all([desktop, start, install].map(path => mkdir(path)));
    await writeFile(join(install, 'HomeHub.exe'), '');
    await writeFile(join(start, 'damaged.lnk'), 'not a shortcut');
    const script = `$ErrorActionPreference = 'Stop'
      . $env:HOMEHUB_COMMON_SCRIPT
      $desktop, $start = $env:HOMEHUB_TEST_DESKTOP, $env:HOMEHUB_TEST_START
      $shell = New-Object -ComObject WScript.Shell
      function Add-Link($name, $target, $icon) {
        $link = $shell.CreateShortcut((Join-Path $start $name))
        $link.TargetPath = $target
        $link.IconLocation = $icon
        $link.Save()
      }
      $program = "$InstallRoot\\HomeHub.exe"
      $old = "$InstallRoot\\runtime\\7a93a05bd30248d2aefddef2e1290a75\\HomeHub.ico,0"
      Add-Link 'pinned.lnk' $program $old
      Add-Link 'chosen.lnk' $program "$env:SystemRoot\\System32\\shell32.dll,4"
      Add-Link 'other.lnk' "$env:SystemRoot\\notepad.exe" $old
      # The taskbar folder is missing where nothing was ever pinned.
      $folders = $desktop, $start, (Join-Path $start 'missing')
      WriteHomeHubShortcuts $folders
      WriteHomeHubShortcuts $folders
      $icons = @{}
      foreach ($file in Get-ChildItem -LiteralPath $desktop, $start -Filter '*.lnk') {
        if ($file.Name -ne 'damaged.lnk') { $icons[$file.Name] = $shell.CreateShortcut($file.FullName).IconLocation }
      }
      @{
        icons = $icons
        target = $shell.CreateShortcut((Join-Path $desktop 'HomeHub.lnk')).TargetPath
        ours = @(HomeHubShortcuts $folders | ForEach-Object { Split-Path -Leaf $_.FullName } | Sort-Object)
        program = $program
        old = $old
        system = $env:SystemRoot
      } | ConvertTo-Json -Compress`;
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        env: {
          ...process.env,
          HOMEHUB_COMMON_SCRIPT: fileURLToPath(new URL('../scripts/Common.ps1', import.meta.url)),
          HOMEHUB_INSTALL: install,
          HOMEHUB_DATA: join(root, 'data'),
          HOMEHUB_TEST_DESKTOP: desktop,
          HOMEHUB_TEST_START: start,
        },
        windowsHide: true,
        timeout: 60000,
      },
    );
    const { icons, target, ours, program, old, system } = JSON.parse(stdout);
    assert.equal(target.toLowerCase(), program.toLowerCase());
    assert.deepEqual(
      icons,
      {
        'HomeHub.lnk': program + ',0',
        'pinned.lnk': program + ',0',
        'chosen.lnk': system + '\\System32\\shell32.dll,4',
        'other.lnk': old,
      },
      'only a shortcut to HomeHub that points into a version is changed',
    );
    assert.deepEqual(ours, ['chosen.lnk', 'HomeHub.lnk', 'pinned.lnk']);
  },
);

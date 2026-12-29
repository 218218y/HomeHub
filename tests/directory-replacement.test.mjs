// The product replaces an installed directory while its last program or a scanner may still hold a file in it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { testWorkspace } from './workspace.mjs';

const source = fileURLToPath(new URL('../windows/DirectoryReplacement.cs', import.meta.url));
const id = () => crypto.randomUUID().replaceAll('-', '');
const content = directory => fs.readFile(join(directory, 'nested', 'program.txt'), 'utf8');

async function installation(t) {
  const root = await testWorkspace(t, 'directory-replacement');
  const destination = join(root, id());
  const prepared = join(root, '.repair-' + id());
  for (const [directory, text] of [
    [destination, 'installed'],
    [prepared, 'repaired'],
  ]) {
    await fs.mkdir(join(directory, 'nested'), { recursive: true });
    await fs.writeFile(join(directory, 'nested', 'program.txt'), text);
  }
  return { root, destination, prepared };
}

// Reports when the class is compiled, so that a test times the replacement alone.
async function replacement(t, { destination, prepared }) {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -Path $env:HOMEHUB_TEST_SOURCE; 'ready'; $null=[Console]::In.ReadLine(); " +
        'try { [DirectoryReplacement]::Replace($env:HOMEHUB_TEST_DESTINATION, $env:HOMEHUB_TEST_PREPARED); $result = 0 } ' +
        'catch { $result = $_.Exception.GetBaseException().NativeErrorCode }; "result:$result"',
    ],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: {
        ...process.env,
        HOMEHUB_TEST_SOURCE: source,
        HOMEHUB_TEST_DESTINATION: destination,
        HOMEHUB_TEST_PREPARED: prepared,
      },
    },
  );
  t.after(() => child.kill());
  const closed = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
  });
  while (!output.includes('ready')) {
    assert.equal(child.exitCode, null, 'PowerShell could not load the replacement class');
    await delay(25);
  }
  return async () => {
    child.stdin.end('\n');
    await closed;
    return Number(output.match(/result:(\d+)/)?.[1]);
  };
}

test('a directory that is in use for a moment is still replaced', { timeout: 60000 }, async t => {
  const paths = await installation(t);
  const replace = await replacement(t, paths);
  const held = await fs.open(join(paths.destination, 'nested', 'program.txt'));
  const result = replace();
  await delay(700);
  assert.equal(await content(paths.destination), 'installed');
  await held.close();
  assert.equal(await result, 0);
  assert.equal(await content(paths.destination), 'repaired');
  assert.deepEqual(await fs.readdir(paths.root), [paths.destination.slice(paths.root.length + 1)]);
});

test(
  'a directory that stays in use is refused in bounded time and keeps the installed version',
  { timeout: 60000 },
  async t => {
    const paths = await installation(t);
    const replace = await replacement(t, paths);
    const held = await fs.open(join(paths.destination, 'nested', 'program.txt'));
    try {
      const started = performance.now();
      assert.equal(await replace(), 5);
      assert.ok(performance.now() - started < 15000);
      assert.equal(await content(paths.destination), 'installed');
      assert.equal(await content(paths.destination + '.replace-new'), 'repaired');
    } finally {
      await held.close();
    }
  },
);

// Every state in which a power cut can leave the three folders, in the order of the replacement.
// `verified` is what the Platform found when it checked the prepared folder before the recovery.
const interruptions = [
  { left: { installed: true, next: true }, verified: true, becomes: 'installed' },
  { left: { next: true, old: true }, verified: true, becomes: 'repaired' },
  { left: { next: true, old: true }, verified: false, becomes: 'installed' },
  { left: { old: true }, verified: false, becomes: 'installed' },
  { left: { next: true }, verified: true, becomes: 'repaired' },
  { left: { next: true }, verified: false, becomes: null },
  { left: { repaired: true, old: true }, verified: false, becomes: 'repaired' },
];

test('a replacement that was cut at any step ends with one whole version', { timeout: 60000 }, async t => {
  const root = await testWorkspace(t, 'directory-recovery');
  const cases = [];
  for (const { left, verified, becomes } of interruptions) {
    const parent = join(root, id());
    const destination = join(parent, id());
    const folders = {
      installed: [destination, 'installed'],
      repaired: [destination, 'repaired'],
      next: [destination + '.replace-new', 'repaired'],
      old: [destination + '.replace-old', 'installed'],
    };
    for (const name of Object.keys(left)) {
      const [directory, text] = folders[name];
      await fs.mkdir(join(directory, 'nested'), { recursive: true });
      await fs.writeFile(join(directory, 'nested', 'program.txt'), text);
    }
    cases.push({ parent, destination, verified, becomes, before: await fs.readdir(parent) });
  }
  const list = join(root, 'cases.json');
  await fs.writeFile(list, JSON.stringify(cases));
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -Path $env:HOMEHUB_TEST_SOURCE; " +
        'foreach ($case in (Get-Content -Raw -Encoding UTF8 $env:HOMEHUB_TEST_CASES | ConvertFrom-Json)) { ' +
        // Twice, because the recovery itself can be cut after its last move.
        "try { 1..2 | ForEach-Object { [DirectoryReplacement]::Recover($case.destination, $case.verified) }; 'recovered' } " +
        "catch { 'refused' } }",
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, HOMEHUB_TEST_SOURCE: source, HOMEHUB_TEST_CASES: list },
    },
  );
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
  });
  await once(child, 'close');
  assert.deepEqual(
    output.trim().split(/\r?\n/),
    cases.map(({ becomes }) => (becomes ? 'recovered' : 'refused')),
  );
  for (const { parent, destination, becomes, before } of cases) {
    if (becomes) {
      assert.equal(await content(destination), becomes);
      assert.deepEqual(await fs.readdir(parent), [destination.slice(parent.length + 1)]);
    } else assert.deepEqual(await fs.readdir(parent), before, 'an unverified folder with nothing to return to is kept');
  }
});

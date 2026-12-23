// Old versions are removed from real directories. Only the supervisor's state and locks are replaced.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { testWorkspace } from './workspace.mjs';
import { cleanInstallation } from '../platform/install-cleanup.mts';
import apps from '../config/apps.json' with { type: 'json' };

const root = fileURLToPath(new URL('..', import.meta.url));
const id = () => crypto.randomUUID().replaceAll('-', '');
const names = async directory => (await fs.readdir(directory)).sort();

async function folder(...path) {
  const directory = join(...path);
  await fs.mkdir(join(directory, 'nested'), { recursive: true });
  await fs.writeFile(join(directory, 'nested', 'module.mjs'), 'export {};\n');
  return directory;
}

function services(install, changes = {}) {
  return {
    install,
    components: ['hub', 'camera'],
    closing: () => false,
    failed: error => {
      throw error;
    },
    platformSelection: async () => null,
    platformLock: async task => {
      await task();
      return true;
    },
    componentSelection: async () => null,
    componentLock: async (_id, task) => {
      await task();
      return true;
    },
    engineSelection: async () => null,
    ...changes,
  };
}

test('accumulated versions are removed while the active and previous versions stay', async t => {
  const install = await testWorkspace(t, 'install-cleanup');
  const runtime = join(install, 'runtime');
  const releases = join(install, 'releases', 'hub');
  const engines = join(install, 'tools', 'go2rtc');
  const [platform, active, previous] = [id(), id(), id()];
  const engine = value => createHash('sha256').update(value).digest('hex');
  for (const name of [platform, id(), id(), id(), '.stage-' + id(), '.repair-' + id(), '.remove-' + id()])
    await folder(runtime, name);
  for (let index = 0; index < 20; index++) await folder(releases, id());
  for (const name of [
    active,
    previous,
    active + '.replace-old',
    id() + '.replace-old',
    id() + '.stage-' + id(),
    'notes',
  ])
    await folder(releases, name);
  await fs.writeFile(join(releases, id()), 'a file is not an installed version');
  for (const name of [engine('current'), engine('old')]) await folder(engines, name);
  const data = await folder(install, 'user-folder');

  const reservations = [];
  const result = await cleanInstallation(
    services(install, {
      platformSelection: async () => new Set([platform]),
      componentSelection: async component => (component === 'hub' ? new Set([active, previous]) : null),
      componentLock: async (component, task) => {
        reservations.push(component);
        await task();
        return true;
      },
      engineSelection: async () => new Set([engine('current')]),
    }),
  );
  assert.equal(result.pending, 0);
  assert.equal(result.removed, 6 + 22 + 1);
  assert.deepEqual(await names(runtime), [platform]);
  const left = await fs.readdir(releases, { withFileTypes: true });
  assert.deepEqual(
    left
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort(),
    [active, previous, active + '.replace-old', 'notes'].sort(),
  );
  assert.equal(left.filter(entry => entry.isFile()).length, 1);
  assert.deepEqual(await names(engines), [engine('current')]);
  await fs.access(data);
  assert.deepEqual([...new Set(reservations)].sort(), ['camera', 'hub']);
  assert.ok(
    reservations.filter(name => name === 'hub').length >= 3,
    'a long cleanup must release the component between batches',
  );
  assert.deepEqual(
    await cleanInstallation(
      services(install, {
        platformSelection: async () => new Set([platform]),
        componentSelection: async () => new Set([active, previous]),
      }),
    ),
    { removed: 0, pending: 0 },
  );
});

test('nothing is removed without a known selection, a reservation or a regular directory', async t => {
  const install = await testWorkspace(t, 'install-cleanup');
  const releases = join(install, 'releases', 'hub');
  const [active, old] = [id(), id()];
  await folder(releases, active);
  await folder(releases, old);
  const unchanged = async (changes, message) => {
    const result = await cleanInstallation(services(install, changes));
    assert.equal(result.removed, 0, message);
    assert.deepEqual(await names(releases), [active, old].sort(), message);
    return result;
  };
  const selected = async component => (component === 'hub' ? new Set([active]) : null);
  await unchanged({}, 'unknown selection');
  assert.equal(
    (
      await unchanged(
        {
          failed: () => {},
          componentSelection: async () => {
            throw new Error('Invalid component state');
          },
        },
        'unreadable state',
      )
    ).pending,
    2,
  );
  assert.equal(
    (await unchanged({ componentSelection: selected, componentLock: async () => false }, 'busy component')).pending,
    1,
  );
  await unchanged({ componentSelection: selected, closing: () => true }, 'shutdown');
  let reads = 0;
  // The version became active between listing it and reserving the component.
  await unchanged(
    {
      componentSelection: async component => (component === 'hub' ? new Set(reads++ ? [active, old] : [active]) : null),
    },
    'changed selection',
  );

  const outside = await folder(install, 'outside');
  const link = join(releases, id());
  await fs.symlink(outside, link, 'junction');
  await cleanInstallation(services(install, { componentSelection: selected }));
  assert.ok((await fs.lstat(link)).isSymbolicLink());
  await fs.access(join(outside, 'nested', 'module.mjs'));
  await fs.unlink(link);

  await folder(outside, old);
  await fs.symlink(outside, join(install, 'runtime'), 'junction');
  const refusals = [];
  await cleanInstallation(
    services(install, {
      platformSelection: async () => new Set([id()]),
      failed: error => refusals.push(error.message),
    }),
  );
  assert.deepEqual(refusals, ['Installed versions must be in a regular directory.']);
  await fs.access(join(outside, old, 'nested', 'module.mjs'));
  await fs.unlink(join(install, 'runtime'));
});

test(
  'a version with a running program stays complete and is removed after the program exits',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async t => {
    const install = await testWorkspace(t, 'install-cleanup');
    const [active, old] = [id(), id()];
    await folder(install, 'runtime', active);
    const directory = await folder(install, 'runtime', old);
    const program = join(directory, 'nested', 'Updater.exe');
    await fs.copyFile(process.execPath, program);
    await fs.writeFile(join(directory, 'LICENSE.txt'), 'read-only fixture');
    await fs.chmod(join(directory, 'LICENSE.txt'), 0o444);
    const child = spawn(program, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
      cwd: install,
      windowsHide: true,
    });
    const exited = once(child, 'exit');
    const run = () => cleanInstallation(services(install, { platformSelection: async () => new Set([active]) }));
    try {
      await once(child.stdout, 'data');
      assert.deepEqual(await run(), { removed: 0, pending: 1 });
      assert.deepEqual(await names(join(install, 'runtime')), [active, old].sort());
      await fs.access(join(directory, 'nested', 'module.mjs'));
    } finally {
      child.kill();
      await exited;
    }
    // Windows can release the program image shortly after the process exits.
    for (let attempt = 0; attempt < 20 && (await run()).pending; attempt++)
      await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(await names(join(install, 'runtime')), [active]);
  },
);

test(
  'the Platform lock excludes an installation and follows its owner',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async t => {
    const workspace = await testWorkspace(t, 'install-cleanup');
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const env = { ...process.env, HOMEHUB_INSTALL: join(workspace, 'install'), HOMEHUB_DATA: join(workspace, 'data') };
    await promisify(execFile)(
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
      { env, windowsHide: true, timeout: 40000 },
    );
    const hold = () => spawn(join(workspace, 'HomeHub-Job.exe'), ['--platform-lock'], { env, windowsHide: true });
    const owner = hold();
    const released = once(owner, 'close');
    const [output] = await once(owner.stdout, 'data');
    assert.equal(output.toString().trim(), 'ready');
    const second = hold();
    assert.deepEqual((await once(second, 'close'))[0], 3);
    const installer = spawn(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `. '${join(root, 'scripts/Common.ps1').replaceAll("'", "''")}'; 'waiting'; WithPlatformLock { 'installed' }`,
      ],
      { env, windowsHide: true },
    );
    let log = '';
    installer.stdout.on('data', bytes => {
      log += bytes;
    });
    const installed = once(installer, 'close');
    while (!log.includes('waiting')) await once(installer.stdout, 'data');
    assert.doesNotMatch(log, /installed/);
    owner.stdin.end();
    await released;
    assert.equal((await installed)[0], 0);
    assert.match(log, /installed/);
  },
);

test('a local backup of a removed version is restored to the active version', async t => {
  const workspace = await testWorkspace(t, 'install-cleanup');
  // Platform paths are fixed when the modules load.
  process.env.HOMEHUB_DATA = join(workspace, 'data');
  process.env.HOMEHUB_INSTALL = join(workspace, 'install');
  const { restoreBackup } = await import('../platform/restore-service.mts');
  const { codeDir } = await import('../platform/paths.mts');
  const { seal } = await import('../platform/integrity.mts');
  const { runtimeRegistry } = await import('../platform/runtime-contract.mts');
  const registry = runtimeRegistry(apps, {});
  const schema = registry.apps.lighting.dataSchema;
  const [active, saved, generation] = [id(), id(), id()];
  async function release(buildId, dataSchema = schema) {
    const directory = await folder(codeDir('lighting', buildId));
    await seal(directory, {
      id: 'lighting',
      apiVersion: 1,
      version: '1.0.0',
      buildId,
      dataSchema,
      offlinePreflight: 1,
    });
  }
  async function backup(dataSchema = schema) {
    const backupId = id();
    const directory = join(process.env.HOMEHUB_DATA, 'backups', backupId);
    await folder(directory, 'lighting');
    await seal(
      directory,
      {
        id: backupId,
        format: 1,
        createdAt: new Date().toISOString(),
        apps: [{ id: 'lighting', buildId: saved, dataSchema }],
      },
      'backup.json',
    );
    return backupId;
  }
  await fs.mkdir(join(process.env.HOMEHUB_DATA, 'state'), { recursive: true });
  await fs.writeFile(
    join(process.env.HOMEHUB_DATA, 'state', 'lighting.json'),
    JSON.stringify({ active: { buildId: active, generation }, previous: null, desired: 'stopped' }),
  );
  await release(active);
  const changes = [];
  const lifecycle = {
    resume: async () => true,
    transition: async (...args) => {
      changes.push({ candidate: args[2], verified: args[3], options: args[5] });
    },
  };
  const recovery = { markFailed() {}, markCleanupPending() {}, check: async () => {}, report: { status: 'clear' } };
  const restore = backupId =>
    restoreBackup(
      registry,
      { create: async () => ({ id: id() }) },
      { id: 'lighting', backupId, portable: false, disaster: false },
      lifecycle,
      recovery,
    );

  const moved = await restore(await backup());
  assert.deepEqual(moved.restored, ['lighting']);
  assert.deepEqual(moved.currentVersion, ['lighting']);
  assert.equal(changes[0].candidate.buildId, active);
  assert.equal(changes[0].verified.buildId, active);
  assert.equal(changes[0].options.snapshotSchema, schema);

  await assert.rejects(restore(await backup(schema + 1)), { code: 'DATA_SCHEMA_MISMATCH' });
  assert.equal(changes.length, 1, 'data from a newer schema must not reach an older version');

  await release(saved);
  const exact = await restore(await backup());
  assert.equal(exact.currentVersion, undefined);
  assert.equal(changes[1].candidate.buildId, saved, 'an installed version is still restored together with its data');
});

test('a folder whose cleanup failed is reported and does not stop the others', async t => {
  const install = await testWorkspace(t, 'install-cleanup');
  const old = id();
  await folder(install, 'releases', 'camera', old);
  const failures = [];
  const unreadable = new Error('unreadable selection');
  const result = await cleanInstallation(
    services(install, {
      failed: error => failures.push(error),
      componentSelection: async component => {
        if (component === 'hub') throw unreadable;
        return new Set([id()]);
      },
    }),
  );
  assert.deepEqual(failures, [unreadable]);
  assert.deepEqual(result, { removed: 1, pending: 1 });
  assert.deepEqual(await names(join(install, 'releases', 'camera')), []);
});

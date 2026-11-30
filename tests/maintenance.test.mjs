import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { automaticBackups, backupPolicy, pruneAutomatic } from '../platform/backup-policy.mjs';
import { exportBackup, importBackup } from '../platform/backup-export.mjs';
import { seal } from '../platform/integrity.mjs';
import { operations } from '../platform/operations.mts';
import { isBackupManifest } from '../platform/backup-contract.mts';
import { cameraEnginePin, runtimeRegistry } from '../platform/runtime-contract.mts';
import { maintenanceRequest } from '../platform/supervisor-policy.mts';
import { snapshotData, validateSnapshot } from '../platform/data.mjs';
import { dataMigrations, validatorFor } from '../platform/data-migrations.mts';
import { validateCameraSnapshot } from '../platform/camera-persistence.mts';
import { keepActiveDreameAccount, restoreWithoutDreameAccount, withoutDreameToken } from '../platform/dreame-data.mts';
import { addressKey } from '../shared/node/camera-persistence.mts';
import { generationSchema, migrationPlan, prepareGeneration, requireDataSchema, requireGeneration } from '../platform/data-schema.mts';
import { recoveryDecision } from '../platform/health-monitor.mts';
import { metadata } from '../platform/state.mts';
import { fault, faults, publicFault, recordFault } from '../platform/faults.mjs';
import { testWorkspace } from './workspace.mjs';
import registry from '../config/apps.json' with { type: 'json' };

test('Dreame upgrades active credentials while backups and data restores never publish historical credentials', async t => {
  const directory = await testWorkspace(t, 'maintenance');
  const source = join(directory, 'source');
  const target = join(directory, 'snapshot');
  const token = 'session.dpapi';
  const revocation = token + '.revoked';
  const oldLayout = requireDataSchema(registry.apps.dreame, { dataSchema: 1 });
  const newLayout = requireDataSchema(registry.apps.dreame, { dataSchema: 2 });
  const migrations = dataMigrations.get('dreame');
  const validate = validatorFor('dreame', 2);
  assert.ok(!oldLayout.persistent.includes(revocation));
  assert.ok(newLayout.persistent.includes(revocation));
  assert.throws(() => migrationPlan(2, 1, migrations), { code: 'DATA_SCHEMA_MISMATCH' });
  await fs.mkdir(source);
  await fs.writeFile(join(source, token), 'token fixture');
  await fs.writeFile(join(source, 'device'), 'historical selection');
  await prepareGeneration(source, 1, 2, migrations, validate);
  assert.equal(await generationSchema(source), 2);
  assert.equal(await fs.readFile(join(source, token), 'utf8'), 'token fixture');

  await fs.writeFile(join(source, revocation), 'invalid marker');
  const backupLayout = withoutDreameToken(newLayout);
  await assert.rejects(snapshotData(backupLayout, source, target, validate), { code: 'SNAPSHOT_CONTENT_INVALID' });
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
  await fs.writeFile(join(source, revocation), '');
  await snapshotData(backupLayout, source, target, validate);
  assert.equal(await fs.readFile(join(target, revocation), 'utf8'), '');
  await assert.rejects(fs.access(join(target, token)), { code: 'ENOENT' });

  const historical = join(directory, 'historical');
  await snapshotData(withoutDreameToken(oldLayout), source, historical);
  await restoreWithoutDreameAccount(historical);
  await prepareGeneration(historical, 1, 2, migrations, validate);
  assert.equal(await fs.readFile(join(historical, 'device'), 'utf8'), 'historical selection');
  assert.equal(await fs.readFile(join(historical, revocation), 'utf8'), '');
  await assert.rejects(fs.access(join(historical, token)), { code: 'ENOENT' });

  const previous = join(directory, 'previous');
  await snapshotData(withoutDreameToken(newLayout), source, previous);
  await keepActiveDreameAccount(previous, source);
  assert.equal(await fs.readFile(join(previous, revocation), 'utf8'), '');
  await assert.rejects(fs.access(join(previous, token)), { code: 'ENOENT' });
  await fs.unlink(join(source, revocation));
  await fs.writeFile(join(source, token), 'current token fixture');
  await keepActiveDreameAccount(previous, source);
  assert.equal(await fs.readFile(join(previous, token), 'utf8'), 'current token fixture');
  await assert.rejects(fs.access(join(previous, revocation)), { code: 'ENOENT' });
});

test('Platform validates runtime registration, maintenance eligibility and historical backup identities', () => {
  const config = runtimeRegistry(registry, { ports: { lighting: 40124 } });
  assert.equal(config.ports.lighting, 40124);
  assert.throws(() => runtimeRegistry(registry, { ports: { lighting: registry.ports.camera } }), /conflicting/);
  assert.throws(() => runtimeRegistry({ ...registry, apps: { ...registry.apps, lighting: {} } }, {}), /manifest/);
  assert.throws(() => runtimeRegistry(registry, { go2rtcExecutable: 'unqualified.exe' }), /Invalid/);

  const id = '9'.repeat(32);
  const app = { id: 'dreame', buildId: '8'.repeat(32) };
  const snapshot = { id, format: 1, createdAt: '2025-01-02T00:00:00.000Z', apps: [app] };
  assert.equal(isBackupManifest(snapshot, id), true);
  assert.equal(isBackupManifest({ ...snapshot, apps: [app, app] }, id), false);
  assert.equal(isBackupManifest({ ...snapshot, apps: [{ ...app, dataSchema: null }] }, id), false);
  assert.equal(isBackupManifest({ ...snapshot, apps: [{ ...app, id: 'platform' }] }, id), false);
  assert.deepEqual(maintenanceRequest(['restore', 'dreame', id, id], true),
    { action: 'restore', args: ['dreame', id], requestId: id });
  assert.throws(() => maintenanceRequest(['restore', 'hub', id, id], true), /Invalid/);
});

test('Camera rollback resolves the engine from the executable bundled in that package', () => {
  const current = runtimeRegistry(registry, {}).go2rtc;
  const previous = current.compatible[0];
  assert.deepEqual(cameraEnginePin(current, registry.go2rtc.sha256), { version: '1.10.0', sha256: registry.go2rtc.sha256 });
  assert.deepEqual(cameraEnginePin(current, previous.sha256), previous);
  assert.equal(previous.version, '1.9.15');
  assert.throws(() => cameraEnginePin(current, '0'.repeat(64)), /unrecognized go2rtc/);
  const conflicting = { ...registry, go2rtc: { ...registry.go2rtc, compatible: [{ ...previous, sha256: current.sha256 }] } };
  assert.throws(() => runtimeRegistry(conflicting, {}), /compatibility pins/);
});

test('Platform validates release metadata and the active generation schema before using them', async t => {
  const folder = await testWorkspace(t, 'maintenance');
  const release = join(folder, 'release.json');
  const identity = { buildId: 'c'.repeat(32), version: '1.2.0', apiVersion: 1 };
  await fs.writeFile(release, JSON.stringify(identity));
  assert.equal((await metadata(folder)).dataSchema, 1);
  assert.equal(await generationSchema(folder), 1);
  await fs.writeFile(release, JSON.stringify({ ...identity, dataSchema: null }));
  await assert.rejects(metadata(folder), { code: 'DATA_SCHEMA_MISMATCH' });
  await fs.writeFile(release, JSON.stringify({ ...identity, version: false }));
  await assert.rejects(metadata(folder), /Invalid release metadata/);
  await fs.writeFile(join(folder, '.homehub-data.json'), JSON.stringify({ format: 1, version: '2' }));
  await assert.rejects(generationSchema(folder), { code: 'DATA_SCHEMA_MISMATCH' });
});

test('maintenance tasks persist their status and interrupted tasks do not rerun', { timeout: 10000 }, async t => {
  const directory = await testWorkspace(t, 'maintenance');
  let finish;
  const blocked = new Promise(resolve => { finish = resolve; });
  const journal = await operations(directory, () => blocked);
  const entry = await journal.enqueue('backup', ['all']);
  assert.equal(journal.pending(), true);
  await assert.rejects(journal.enqueue('backup', ['all']), /already pending/);
  finish({ id: 'backup-result' });
  while (journal.pending()) await delay(20);
  const restarted = await operations(directory, () => assert.fail('did not authorize another operation'));
  assert.equal(restarted.get(entry.id).result.id, 'backup-result');
  const persisted = await fs.readFile(join(directory, 'operations.json'), 'utf8').then(JSON.parse);
  persisted[0].status = 'running';
  await fs.writeFile(join(directory, 'operations.json'), JSON.stringify(persisted));
  const recovered = await operations(directory, () => assert.fail('an interrupted operation must not repeat'));
  assert.equal(recovered.get(entry.id).status, 'interrupted');
});

test('a completed maintenance task leaves running state during a journal outage and is later flushed once', async t => {
  const home = await testWorkspace(t, 'maintenance');
  const directory = join(home, 'state');
  const offline = join(home, 'offline');
  await fs.mkdir(directory);
  let started;
  let finish;
  let executions = 0;
  const running = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { finish = resolve; });
  const journal = await operations(directory, async () => { executions++; started(); return blocked; });
  const entry = await journal.enqueue('backup', ['all']);
  await running;
  await fs.rename(directory, offline);
  try {
    finish({ id: 'committed-result' });
    while (journal.pending()) await delay(20);
    assert.equal(journal.get(entry.id).status, 'completed');
    assert.equal(journal.status(), 'journalUnavailable');
    assert.equal(JSON.parse(await fs.readFile(join(offline, 'operations.json')))[0].status, 'running');
    await assert.rejects(journal.enqueue('backup', ['all']), { code: 'ENOENT' });
  } finally { await fs.rename(offline, directory); }
  await journal.flush();
  const restarted = await operations(directory, () => assert.fail('completed operation replayed'));
  assert.deepEqual(restarted.get(entry.id).result, { id: 'committed-result' });
  assert.equal(journal.status(), 'ready');
  assert.equal(executions, 1);
});

const requestIdAt = (time, suffix = 'a') => 'ff' + time.toString(16).padStart(12, '0') + suffix.repeat(18);

test('a maintenance request survives a lost response and cannot be replayed after journal rotation', async t => {
  const directory = await testWorkspace(t, 'maintenance');
  let executions = 0;
  const run = async () => ({ count: ++executions });
  const key = requestIdAt(Date.now());
  const journal = await operations(directory, run);
  const [first, repeated] = await Promise.all([
    journal.enqueue('restore', ['dreame', 'backup-id'], key),
    journal.enqueue('restore', ['dreame', 'backup-id'], key),
  ]);
  assert.equal(first.id, repeated.id);
  await assert.rejects(journal.enqueue('restore', ['dreame', 'another-backup-id'], key), /another action/);
  while (journal.pending()) await delay(10);
  const file = join(directory, 'operations.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  const entries = Array.from({ length: 100 }, (_, i) => ({
    id: i.toString(16).padStart(32, '0'), status: 'completed', action: 'backup', args: ['all'],
  }));
  await fs.writeFile(file, JSON.stringify([...saved, ...entries]));
  const recovered = await operations(directory, run);
  const extra = await recovered.enqueue('backup', ['all']);
  while (recovered.pending()) await delay(10);
  assert.equal(recovered.get().some(job => job.id === extra.id), true);
  assert.deepEqual((await recovered.enqueue('restore', ['dreame', 'backup-id'], key)).result, { count: 1 });
  assert.equal(executions, 2);
  const expired = requestIdAt(Date.now() - 86_460_000, 'b');
  await assert.rejects(recovered.enqueue('restart', ['dreame'], expired), /expired/);
});

test('rotating an expired request commits its rejection boundary across restart and clock rollback', async t => {
  const directory = await testWorkspace(t, 'maintenance');
  const originalTime = Date.now();
  let now = originalTime;
  t.mock.method(Date, 'now', () => now);
  const id = requestIdAt(now);
  let journal = await operations(directory, async () => ({ verified: true }));
  await journal.enqueue('restart', ['camera'], id);
  while (journal.pending()) await delay(10);

  const file = join(directory, 'operations.json');
  const records = JSON.parse(await fs.readFile(file, 'utf8'));
  const recent = Array.from({ length: 99 }, (_, i) => ({
    id: i.toString(16).padStart(32, '0'), status: 'completed', action: 'backup', args: ['all'],
  }));
  await fs.writeFile(file, JSON.stringify([...records, ...recent]));
  now += 86_460_000;
  journal = await operations(directory, () => null);
  await journal.enqueue('backup', ['all']);
  while (journal.pending()) await delay(10);
  assert.equal(journal.get(id), null);
  assert.ok(Array.isArray(JSON.parse(await fs.readFile(file, 'utf8'))));

  now = originalTime;
  journal = await operations(directory, () => assert.fail('Expired operation was dispatched again'));
  await assert.rejects(journal.enqueue('restart', ['camera'], id), /expired/);
});

test('a checkpoint write failure keeps the journal intact and prevents dispatch', async t => {
  const directory = await testWorkspace(t, 'maintenance');
  const checkpoint = join(directory, 'operations-expiry.json');
  const journal = await operations(directory, () => assert.fail('Dispatched during a failed checkpoint'));
  await fs.mkdir(checkpoint);
  await assert.rejects(journal.enqueue('backup', ['all'], requestIdAt(Date.now())));
  assert.equal(journal.status(), 'journalUnavailable');
  await journal.flush();
  assert.equal(journal.status(), 'journalUnavailable');
  await assert.rejects(fs.access(join(directory, 'operations.json')), { code: 'ENOENT' });
  await fs.rmdir(checkpoint);
  await journal.flush();
  assert.equal(journal.status(), 'ready');
  assert.ok(JSON.parse(await fs.readFile(checkpoint, 'utf8')).cutoff > 0);
});

test('an existing legacy receipt remains readable and a missing legacy key is never resubmitted', async t => {
  const directory = await testWorkspace(t, 'maintenance');
  const id = Date.now().toString(16).padStart(12, '0') + 'b'.repeat(20);
  const receipt = { id, action: 'restart', args: ['camera'], status: 'completed', clientRequest: true };
  await fs.writeFile(join(directory, 'operations.json'), JSON.stringify([receipt]));
  const journal = await operations(directory, () => assert.fail('Missing legacy request was dispatched'));
  assert.deepEqual(await journal.enqueue('restart', ['camera'], id), receipt);
  await assert.rejects(journal.enqueue('restart', ['camera'], id.slice(0, -1) + 'a'), /Legacy/);
});

test('automatic backup retention touches verified automatic backups only', async t => {
  const root = await testWorkspace(t, 'maintenance');
  const options = backupPolicy({ enabled: true, intervalHours: 24, keep: 2, minimumFreeMiB: 1024 });
  assert.throws(() => backupPolicy({ ...options, enabled: true, keep: 0 }));
  async function backup(day, automatic = true, portable = false) {
    const id = crypto.randomUUID().replaceAll('-', '');
    const target = join(root, id);
    await fs.mkdir(target);
    await fs.writeFile(join(target, 'snapshot.txt'), 'verified');
    await seal(target, { id, createdAt: new Date(Date.UTC(2025, 1, day)).toISOString(),
      automatic, apps: [{ id: 'hub', buildId: '1'.repeat(32) }], format: portable ? 2 : 1 }, 'backup.json');
    return id;
  }
  const expired = await backup(1);
  const pinned = await backup(2);
  const damaged = await backup(3);
  await fs.appendFile(join(root, damaged, 'snapshot.txt'), 'broken');
  const manual = await backup(4, false);
  const portable = await backup(5, true, true);
  await backup(6);
  await backup(7);
  assert.deepEqual(await pruneAutomatic(root, options.keep, id => id === pinned), [expired]);
  assert.equal((await automaticBackups(root)).length, 4);
  await assert.rejects(fs.access(join(root, expired)), { code: 'ENOENT' });
  for (const id of [pinned, damaged, manual, portable]) await fs.access(join(root, id));
});

test('encrypted export authenticates the archive and imports only complete backups', { timeout: 20000 }, async t => {
  const root = await testWorkspace(t, 'maintenance');
  const data = join(root, 'data');
  const backups = join(data, 'backups');
  const destination = join(root, 'external');
  const imported = join(root, 'imported');
  const id = 'a'.repeat(32);
  const source = join(backups, id);
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(destination);
  const contents = Buffer.from('camera-secret-fixture'.repeat(7500));
  await fs.mkdir(join(source, 'empty'));
  await fs.writeFile(join(source, 'example.json'), contents);
  await seal(source, { id, createdAt: '2026-01-01T00:00:00.000Z',
    apps: [{ id: 'hub', buildId: '1'.repeat(32) }], format: 2 }, 'backup.json');
  const passphrase = Buffer.from('test fixture passphrase one');
  const run = directory => exportBackup(backups, id, directory, [data], passphrase);
  await assert.rejects(run(data), /separate backup directory/);
  const filename = id + '.hhbackup';
  assert.deepEqual(await run(destination), { id, portable: true, encrypted: true, verified: true, file: filename });
  await assert.rejects(run(destination), /already exists/);
  assert.deepEqual(await fs.readdir(destination), [filename]);
  const archive = join(destination, filename);
  const encrypted = await fs.readFile(archive);
  assert.equal(encrypted.includes(Buffer.from('camera-secret-fixture')), false);
  assert.equal(encrypted.includes(Buffer.from('example.json')), false);
  await assert.rejects(importBackup(archive, imported, Buffer.from('test fixture wrong passphrase')), /authenticate/);
  const broken = Buffer.from(encrypted);
  broken[broken.length - 1] ^= 1;
  const tampered = join(root, 'tampered.hhbackup');
  await fs.writeFile(tampered, broken);
  await assert.rejects(importBackup(tampered, imported, passphrase), /authenticate/);
  assert.deepEqual(await fs.readdir(imported), []);
  assert.deepEqual(await importBackup(archive, imported, passphrase), { id, portable: true, verified: true });
  assert.deepEqual(await fs.readFile(join(imported, id, 'example.json')), contents);
  assert.deepEqual(await fs.readdir(join(imported, id, 'empty')), []);
  await assert.rejects(importBackup(archive, imported, passphrase), /already exists/);
});

test('SQLite snapshots preserve committed WAL writes in one portable database', async t => {
  const folder = await testWorkspace(t, 'sqlite-snapshot');
  const source = join(folder, 'source');
  const target = join(folder, 'target');
  const layout = { database: 'state.sqlite3' };
  await fs.mkdir(source);
  const original = new DatabaseSync(join(source, layout.database));
  try {
    original.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE samples (value INTEGER); INSERT INTO samples VALUES (17)");
    assert.ok((await fs.stat(join(source, layout.database + '-wal'))).size > 0);
    await snapshotData(layout, source, target);
    await validateSnapshot(layout, target);
    assert.deepEqual(await fs.readdir(target), [layout.database]);
    const staged = new DatabaseSync(join(target, layout.database), { readOnly: true });
    try { assert.equal(staged.prepare('SELECT value FROM samples').get().value, 17); }
    finally { staged.close(); }
    assert.equal(original.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally { original.close(); }
});

test('snapshot retries a mid-copy edit and refuses to publish a persistently changing tree', async t => {
  const root = await testWorkspace(t, 'maintenance');
  const source = join(root, 'data');
  const target = join(root, 'backup');
  const spec = { persistent: ['settings.json', 'empty'] };
  await fs.mkdir(join(source, 'empty'), { recursive: true });
  const settings = join(source, 'settings.json');
  await fs.writeFile(settings, 'before');
  const copy = fs.copyFile.bind(fs);
  let attempts = 0;
  let continuous = false;
  t.mock.method(fs, 'copyFile', async (...args) => {
    await copy(...args);
    if (++attempts === 1 || continuous) await fs.writeFile(settings, 'changed ' + attempts);
  });
  await snapshotData(spec, source, target);
  assert.equal(await fs.readFile(join(target, 'settings.json'), 'utf8'), 'changed 1');
  assert.deepEqual(await fs.readdir(join(target, 'empty')), []);
  assert.equal(attempts, 2);
  continuous = true;
  const incomplete = join(root, 'incomplete');
  await assert.rejects(snapshotData(spec, source, incomplete), { code: 'SNAPSHOT_CHANGED' });
  await assert.rejects(fs.access(incomplete), { code: 'ENOENT' });
});

test('snapshot publishes the staged files after a transient Windows access denial', async t => {
  const root = await testWorkspace(t, 'maintenance');
  const source = join(root, 'source');
  const target = join(root, 'target');
  await fs.mkdir(source);
  await fs.writeFile(join(source, 'settings.json'), '{"version":1}');
  const rename = fs.rename.bind(fs);
  let attempted = 0;
  t.mock.method(fs, 'rename', async (...args) => {
    if (++attempted === 1) throw Object.assign(new Error('Sharing violation'), { code: 'EPERM', syscall: 'rename' });
    return rename(...args);
  });
  await snapshotData({ persistent: ['settings.json'] }, source, target);
  assert.equal(attempted, 2);
  assert.deepEqual(await fs.readdir(target), ['settings.json']);
  assert.equal(await fs.readFile(join(target, 'settings.json'), 'utf8'), '{"version":1}');
});

test('snapshot refuses missing, inaccessible, or non-file required component data', async t => {
  const root = await testWorkspace(t, 'maintenance');
  const source = join(root, 'component');
  const target = join(root, 'snapshot');
  const database = join(source, 'state.sqlite');
  const spec = { database: 'state.sqlite', persistent: ['config.json', 'optional.json'], requiredPersistent: ['config.json'] };
  const run = () => snapshotData(spec, source, target);
  await assert.rejects(run(), { code: 'SNAPSHOT_SOURCE_INVALID' });
  await fs.mkdir(source);
  await assert.rejects(run(), { code: 'SNAPSHOT_SOURCE_INVALID' });
  await fs.mkdir(database);
  await assert.rejects(run(), { code: 'SNAPSHOT_SOURCE_INVALID' });
  await fs.rmdir(database);
  const sqlite = new DatabaseSync(database);
  sqlite.exec('CREATE TABLE settings (value TEXT)');
  sqlite.close();
  await assert.rejects(run(), { code: 'SNAPSHOT_SOURCE_INVALID' });
  await fs.writeFile(join(source, 'config.json'), '{}');
  const stat = fs.lstat.bind(fs);
  const denied = t.mock.method(fs, 'lstat', (file, ...args) => file === database
    ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) : stat(file, ...args));
  await assert.rejects(run(), { code: 'EACCES' });
  denied.mock.restore();
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
  await run();
  assert.deepEqual((await fs.readdir(target)).sort(), ['config.json', 'state.sqlite']);
});

test('data schema gate keeps old schema-one backups available and rejects an unknown migration', () => {
  const registry = { dataSchema: 1 };
  assert.equal(requireDataSchema(registry, {}, { dataSchema: 1 }), registry);
  assert.throws(() => requireDataSchema(registry, { dataSchema: 2 }), { code: 'DATA_SCHEMA_MISMATCH' });
  assert.throws(() => requireDataSchema({ dataSchema: 2 }, {}, { dataSchema: 2 }), { code: 'DATA_SCHEMA_MISMATCH' });
});

test('an access failure publishing a multi-file snapshot leaves the target absent', async t => {
  const workspace = await testWorkspace(t, 'maintenance');
  const source = join(workspace, 'source');
  const target = join(workspace, 'snapshot');
  await fs.mkdir(source);
  await fs.writeFile(join(source, 'a.json'), '{}');
  await fs.writeFile(join(source, 'b.json'), '{}');
  t.mock.method(fs, 'rename', async (stage, destination) => {
    assert.equal(destination, target);
    assert.deepEqual((await fs.readdir(stage)).sort(), ['a.json', 'b.json']);
    throw Object.assign(new Error('Windows refused the directory move'), { code: 'EACCES' });
  });
  await assert.rejects(snapshotData({ persistent: ['a.json', 'b.json'] }, source, target), { code: 'EACCES' });
  assert.deepEqual(await fs.readdir(workspace), ['source']);
});

test('migration cannot seal a candidate containing an invalid SQLite database', async t => {
  const folder = await testWorkspace(t, 'maintenance');
  const name = 'data.sqlite3';
  const migrations = new Map([[1, directory => fs.writeFile(join(directory, name), 'invalid database')]]);
  await assert.rejects(prepareGeneration(folder, 1, 2, migrations, path => validateSnapshot({ database: name }, path)),
    { code: 'SNAPSHOT_CONTENT_INVALID' });
  assert.equal(await generationSchema(folder), 1);
});

test('numbered migrations operate on a candidate and record the version only after success', async t => {
  const workspace = await testWorkspace(t, 'maintenance');
  const original = join(workspace, 'original');
  const candidate = join(workspace, 'candidate');
  await fs.mkdir(original);
  await fs.writeFile(join(original, 'records'), 'old');
  await fs.cp(original, candidate, { recursive: true });
  await assert.rejects(prepareGeneration(candidate, 1, 2), { code: 'DATA_SCHEMA_MISMATCH' });
  await assert.rejects(prepareGeneration(candidate, 1, 2, new Map([[1, () => { throw new Error('interrupted migration'); }]])), /interrupted/);
  assert.equal(await generationSchema(candidate), 1);
  await prepareGeneration(candidate, 1, 2, new Map([[1, directory => fs.writeFile(join(directory, 'records'), 'new')]]));
  await assert.rejects(requireGeneration(candidate, { dataSchema: 1 }), { code: 'DATA_SCHEMA_MISMATCH' });
  await requireGeneration(candidate, { dataSchema: 2 });
  assert.equal(await fs.readFile(join(original, 'records'), 'utf8'), 'old');
});

test('a damaged diagnostics journal cannot be overwritten by the next failure', async t => {
  const root = await testWorkspace(t, 'maintenance');
  const file = join(root, 'faults.json');
  await fs.writeFile(file, '{damaged');
  await assert.rejects(recordFault(fault(new Error(), 'backup', 'camera'), file), SyntaxError);
  assert.equal(await fs.readFile(file, 'utf8'), '{damaged');
});

test('maintenance failures keep a searchable identifier without raw filesystem details', { timeout: 10000 }, async t => {
  const root = await testWorkspace(t, 'maintenance');
  const file = join(root, 'faults.json');
  const secret = 'file with camera login';
  const issue = Object.assign(new Error(secret), { code: 'EACCES', syscall: 'rename' });
  const journal = await operations(root, () => { throw issue; }, async (failure, action, component, id) => {
    const record = fault(failure, action, component, id);
    await recordFault(record, file);
    return publicFault(failure, record);
  });
  const queued = await journal.enqueue('backup', ['camera']);
  while (journal.pending()) await delay(20);
  const result = journal.get(queued.id);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'accessDenied');
  assert.equal(result.errorId, queued.id);
  assert.deepEqual((await faults(file)).map(({ id, action, component, code, fileOperation }) => [id, action, component, code, fileOperation]), [
    [queued.id, 'backup', 'camera', 'accessDenied', 'rename'],
  ]);
  assert.equal((await fs.readFile(file, 'utf8')).includes(secret), false);
});

test('watchdog bounds persistent infrastructure faults and leaves non-ready devices alone', () => {
  const unavailable = { live: true, ready: false, reason: 'healthUnavailable' };
  const detected = recoveryDecision(null, unavailable, 1000);
  assert.equal(recoveryDecision(detected, unavailable, 120999).restart, false);
  assert.equal(recoveryDecision(detected, unavailable, 121000).restart, true);
  const offline = { live: true, ready: false, reason: 'notReady' };
  const changed = recoveryDecision(detected, offline, 60000);
  assert.equal(recoveryDecision(changed, offline, 9999999).restart, false);
  assert.equal(recoveryDecision(changed, unavailable, 9999999).startedAt, 9999999);
  const dead = { live: false, ready: false, reason: 'appUnresponsive' };
  assert.equal(recoveryDecision({ missed: 1 }, dead, 1).restart, false);
  assert.equal(recoveryDecision({ missed: 2 }, dead, 2).restart, true);
});

test('camera snapshots publish valid go2rtc YAML and recoverable or orphaned address records', { timeout: 120000 }, async t => {
  const folder = await testWorkspace(t, 'maintenance');
  const source = join(folder, 'live');
  const target = join(folder, 'snapshot');
  const settings = 'camera-addresses.json';
  const journal = 'camera-address-recovery.json';
  const spec = { persistent: ['go2rtc.yaml', settings, journal], requiredPersistent: ['go2rtc.yaml'] };
  const validator = join(folder, 'camera-config.exe');
  await promisify(execFile)('go', ['-C', 'apps/camera/build', 'build', '-mod=readonly', '-o', validator, './config-check'],
    { cwd: new URL('../', import.meta.url), windowsHide: true });
  const validate = directory => validateCameraSnapshot(directory, validator);
  const host = '192.168.4.2';
  const key = addressKey({ host, did: 'test', model: 'camera' });
  const pending = { [key]: { previous: host, desired: '192.168.4.3', channels: ['Channel'] } };
  const config = join(source, 'go2rtc.yaml');
  const fixture = 'xiaomi: {test: example}\nstreams:\n  Channel: ["xiaomi://test@192.168.4.2?did=test&model=camera"]\n' +
    '  spare: null\n  Secondary: {url: "rtsp://localhost/example"}';
  await fs.mkdir(source);
  for (const invalid of ['streams: [', 'streams: {Channel: [42]}', 'streams: {}\n---\nstreams: [',
    'streams: {Channel: false}', 'streams: {Channel: [], Channel: []}']) {
    await fs.writeFile(config, invalid);
    await assert.rejects(snapshotData(spec, source, target, validate), { code: 'SNAPSHOT_CONTENT_INVALID' });
    await assert.rejects(fs.access(target), { code: 'ENOENT' });
  }
  await fs.writeFile(config, fixture);
  await fs.writeFile(join(source, journal), JSON.stringify(pending));
  await fs.writeFile(join(source, settings), JSON.stringify({ [key]: '192.168.4.9' }));
  await assert.rejects(snapshotData(spec, source, target, validate), { code: 'SNAPSHOT_CONTENT_INVALID' });
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(folder)).sort(), ['camera-config.exe', 'live']);
  assert.equal(JSON.parse(await fs.readFile(join(source, settings), 'utf8'))[key], '192.168.4.9');
  for (const [index, address] of [pending[key].previous, pending[key].desired].entries()) {
    await fs.writeFile(join(source, settings), JSON.stringify({ [key]: address }));
    const coherent = join(folder, 'accepted-' + index);
    await snapshotData(spec, source, coherent, validate);
    await validateSnapshot(spec, coherent, validate);
    assert.deepEqual(JSON.parse(await fs.readFile(join(coherent, journal), 'utf8')), pending);
  }
  await fs.unlink(join(source, settings));
  await fs.writeFile(join(source, journal), JSON.stringify({
    [key]: { ...pending[key], previous: '192.168.4.8' },
  }));
  await assert.rejects(snapshotData(spec, source, target, validate), { code: 'SNAPSHOT_CONTENT_INVALID' });
  await fs.writeFile(config, 'streams: {}');
  await snapshotData(spec, source, target, validate);
  assert.equal(JSON.parse(await fs.readFile(join(target, journal), 'utf8'))[key].previous, '192.168.4.8');
});

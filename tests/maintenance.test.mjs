import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { automaticBackups, backupPolicy, pruneAutomatic } from '../platform/backup-policy.mjs';
import { exportBackup, importBackup } from '../platform/backup-export.mjs';
import { seal } from '../platform/integrity.mjs';
import { operations } from '../platform/operations.mjs';
import { snapshotData } from '../platform/data.mjs';
import { recoveryDecision } from '../platform/recovery-policy.mjs';
import { fault, faults, publicFault, recordFault } from '../platform/faults.mjs';
import { testWorkspace } from './workspace.mjs';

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
      automatic, format: portable ? 2 : 1 }, 'backup.json');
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
  await seal(source, { id, apps: [{ id: 'hub' }], format: 2 }, 'backup.json');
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
  assert.deepEqual(await fs.readdir(incomplete), []);
});

test('maintenance failures keep a searchable identifier without raw filesystem details', { timeout: 10000 }, async t => {
  const root = await testWorkspace(t, 'maintenance');
  const file = join(root, 'faults.json');
  const secret = 'file with camera login';
  const issue = Object.assign(new Error(secret), { code: 'EACCES' });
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
  assert.deepEqual((await faults(file)).map(({ id, action, component, code }) => [id, action, component, code]), [
    [queued.id, 'backup', 'camera', 'accessDenied'],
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

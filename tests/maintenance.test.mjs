import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { automaticBackups, backupPolicy, pruneAutomatic } from '../platform/backup-policy.mjs';
import { exportBackup } from '../platform/backup-export.mjs';
import { seal } from '../platform/integrity.mjs';
import { operations } from '../platform/operations.mjs';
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

test('external backup export verifies and publishes the copy once', async t => {
  const root = await testWorkspace(t, 'maintenance');
  const data = join(root, 'data');
  const backups = join(data, 'backups');
  const destination = join(root, 'external');
  const id = 'a'.repeat(32);
  const source = join(backups, id);
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(destination);
  await fs.writeFile(join(source, 'example.json'), '{}');
  await seal(source, { id, apps: [{ id: 'hub' }], format: 2 }, 'backup.json');
  await assert.rejects(exportBackup(backups, id, data, [data]), /separate backup directory/);
  assert.deepEqual(await exportBackup(backups, id, destination, [data]), { id, portable: true, verified: true });
  assert.deepEqual(await exportBackup(backups, id, destination, [data]), { id, portable: true, verified: true, unchanged: true });
  await fs.writeFile(join(destination, id, 'example.json'), 'changed');
  await assert.rejects(exportBackup(backups, id, destination, [data]), /verification failed/);
  assert.deepEqual(await fs.readdir(destination), [id]);
});

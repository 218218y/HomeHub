import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { codeDir, exists, safeId } from './paths.mjs';
import { backupAccount, backupRoot } from './backup-store.mjs';
import { verify } from './integrity.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { copyRelease } from './release-store.mjs';
import { releaseDataSchema, requireDataSchema } from './data-schema.mjs';
import { beginRestore, commitRestore, finishRestore } from './restore-journal.mjs';
import { state } from './state.mjs';
import { event } from './events.mjs';
import { rejected } from './operation-coordinator.mts';

export async function restoreBackup(registry, backups, { id, backupId, portable, disaster }, lifecycle, recovery) {
  const directory = join(backupRoot, backupId);
  const record = await verify(directory, 'backup.json', entry =>
    entry.id === backupId && entry.format === (portable ? 2 : 1) && Array.isArray(entry.apps) &&
    entry.apps.every(item => item && typeof item.id === 'string' && Object.hasOwn(registry.apps, item.id)))
    .catch(() => { throw rejected('Backup integrity verification failed'); });
  const targets = id === 'all' ? record.apps.map(item => item.id) : [id];
  if (!targets.length || new Set(targets).size !== targets.length) throw rejected('Invalid backup component list');
  if (portable) await verifyRelease(join(directory, 'platform'), 'platform');

  const account = backupAccount();
  const plan = [];
  for (const name of targets) {
    const snapshot = record.apps.find(app => app.id === name);
    const current = await state(name);
    if (!snapshot || (!current && !portable) || !safeId(snapshot.buildId)) throw rejected('Backup or installed component is missing');
    const dropSession = name === 'dreame' && await exists(join(directory, name, 'session.dpapi')) &&
      (!account.sid || account.sid !== record.account?.sid || account.computer !== record.account?.computer);
    if (dropSession && !portable) throw rejected('Dreame account backup requires the original Windows account and computer');
    const packageDir = portable ? join(directory, 'releases', name) : codeDir(name, snapshot.buildId);
    const verified = await verifyRelease(packageDir, name);
    if (verified.buildId !== snapshot.buildId) throw rejected('Release ID differs from the backup manifest');
    requireDataSchema(registry.apps[name], verified, snapshot);
    plan.push({ name, current, verified, packageDir, dropSession, snapshotSchema: releaseDataSchema(snapshot),
      candidate: { buildId: verified.buildId, generation: crypto.randomUUID().replaceAll('-', '') } });
  }

  const installed = plan.filter(item => item.current);
  const point = installed.length && !disaster ? await backups.create(registry, installed.map(item => item.name)) : null;
  const preserved = installed.length && disaster ? await backups.preserveForRecovery(backupId, installed) : null;
  if (portable) {
    for (const item of plan) await copyRelease(item.name, item.packageDir);
  }
  const entries = plan.map(({ name, current, candidate }) => ({ id: name, before: current, candidate,
    ...(disaster && { holdOriginal: true }) }));
  await beginRestore(entries);
  try {
    for (const { name, current, verified, dropSession, candidate, snapshotSchema } of plan) {
      await lifecycle.transition(name, current, candidate, verified, join(directory, name), {
        desired: 'stopped', systemRestore: true, snapshotSchema,
        prepare: dropSession ? target => fs.rm(join(target, 'session.dpapi'), { force: true }) : undefined,
      });
    }
    await commitRestore(entries);
  } catch (error) {
    recovery.markFailed(targets);
    await recovery.check(false, true);
    if (recovery.report.status !== 'clear') throw rejected('Restore failed and recovery is pending. See Manage.cmd restore-recovery.');
    throw error;
  }
  try { await finishRestore(); }
  catch { recovery.markCleanupPending(targets); }
  const readiness = await Promise.all(plan.map(async ({ name, current, candidate, verified }) => {
    const ready = current?.desired !== 'running' || await lifecycle.resume(name, candidate, verified);
    await event(name, 'restore', ready ? 'ready' : 'restartPending');
    return ready;
  }));
  const restartPending = targets.filter((_, index) => !readiness[index]);
  return { restored: targets, safetyBackupId: point?.id ?? null,
    ...(restartPending.length && { restartPending }),
    ...(disaster && { recoveryCopyId: preserved?.id ?? null }),
    reauthenticate: plan.filter(item => item.dropSession).map(item => item.name) };
}

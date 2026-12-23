import { join } from 'node:path';
import { codeDir, exists } from './paths.mjs';
import { isBackupManifest } from './backup-contract.mts';
import type { BackupManifest } from './backup-contract.mts';
import type { BackupTools, Installed } from './backup-store.mts';
import type { ComponentId, Registry } from './runtime-contract.mts';
import { componentSpec } from './runtime-contract.mts';
import type { ReleaseIdentity } from './release-contract.mts';
import type { RecoveryReport } from './restore-coordinator.mts';
import type { createLifecycle } from './lifecycle.mts';

type RestoreRequest = {
  id: ComponentId | 'all';
  backupId: string;
  portable: boolean;
  disaster: boolean;
  transfer?: boolean;
};
type RestoreRecovery = {
  markFailed(components: ComponentId[]): void;
  markCleanupPending(components: ComponentId[]): void;
  check(initial: boolean, restart: boolean): Promise<void>;
  readonly report: RecoveryReport;
};
import { backupRoot } from './backup-store.mts';
import { verify } from './integrity.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { copyRelease } from './release-store.mjs';
import { releaseDataSchema, requireDataSchema } from './data-schema.mts';
import { restoreWithoutDreameAccount, withoutDreameToken } from './dreame-data.mts';
import { beginRestore, commitRestore, finishRestore } from './restore-journal.mjs';
import { state } from './state.mts';
import { event } from './events.mjs';
import { rejected } from './operation-coordinator.mts';
import { dataMigrations } from './data-migrations.mts';
import { migrationPlan } from './data-schema.mts';
import { transferComponents, prepareTransferData, validateLocalCameraAuthorization } from './transfer-data.mjs';

export async function restoreBackup(
  registry: Registry,
  backups: BackupTools,
  { id, backupId, portable, disaster, transfer = false }: RestoreRequest,
  lifecycle: ReturnType<typeof createLifecycle>,
  recovery: RestoreRecovery,
) {
  const directory = join(backupRoot, backupId);
  const record: BackupManifest = await verify(
    directory,
    'backup.json',
    (entry: unknown) =>
      isBackupManifest(entry, backupId) &&
      entry.format === (transfer ? 3 : portable ? 2 : 1) &&
      (!transfer || entry.credentialState === 'local'),
  ).catch(() => {
    throw rejected('Backup integrity verification failed');
  });
  const targets = id === 'all' ? record.apps.map(item => item.id) : [id];
  if (transfer && (portable || disaster || targets.some(name => !transferComponents.includes(name))))
    throw rejected('Invalid device transfer targets');
  if (portable) await verifyRelease(join(directory, 'platform'), 'platform');

  const plan = [];
  for (const name of targets) {
    const spec = componentSpec(registry, name);
    const snapshot = record.apps.find(app => app.id === name);
    const current = await state(name);
    if (!snapshot || (!current && !portable)) throw rejected('Backup or installed component is missing');
    const snapshotSchema = releaseDataSchema(snapshot);
    const historicalDreame = name === 'dreame' && snapshotSchema < spec.dataSchema;
    if (historicalDreame && !current)
      throw rejected('Install a current Dreame component before restoring historical Dreame data.');
    const importRelease = portable && !historicalDreame;
    // An update keeps only the active version and the one before it. An older local
    // backup holds data without code, so its data moves to the active version.
    const replaced = !portable && !transfer && !historicalDreame && !(await exists(codeDir(name, snapshot.buildId)));
    const buildId = (transfer || historicalDreame || replaced) && current ? current.active.buildId : snapshot.buildId;
    const packageDir = importRelease ? join(directory, 'releases', name) : codeDir(name, buildId);
    const verified: ReleaseIdentity = await verifyRelease(packageDir, name);
    if (verified.buildId !== buildId) throw rejected('Release ID differs from the expected build');
    if (transfer || replaced) {
      requireDataSchema(spec, snapshot);
      requireDataSchema(spec, verified);
      migrationPlan(snapshotSchema, releaseDataSchema(verified), dataMigrations.get(name));
    } else if (historicalDreame) {
      requireDataSchema(spec, snapshot);
      requireDataSchema(spec, verified, { dataSchema: spec.dataSchema });
    } else {
      requireDataSchema(spec, verified, snapshot);
    }
    plan.push({
      name,
      current,
      verified,
      packageDir,
      importRelease,
      replaced,
      snapshotSchema,
      candidate: { buildId: verified.buildId, generation: crypto.randomUUID().replaceAll('-', '') },
    });
  }

  const installed = plan.filter((item): item is typeof item & Installed => item.current !== null);
  const point =
    installed.length && !disaster
      ? await backups.create(
          registry,
          installed.map(item => item.name),
        )
      : null;
  const preserved = installed.length && disaster ? await backups.preserveForRecovery(backupId, installed) : null;
  for (const item of plan) if (item.importRelease) await copyRelease(item.name, item.packageDir);
  const entries = plan.map(({ name, current, candidate }) => ({
    id: name,
    before: current,
    candidate,
    ...(disaster && { holdOriginal: true as const }),
  }));
  await beginRestore(entries);
  try {
    for (const { name, current, verified, candidate, snapshotSchema } of plan) {
      await lifecycle.transition(name, current, candidate, verified, join(directory, name), {
        desired: 'stopped',
        systemRestore: true,
        snapshotSchema,
        forceStopped: transfer,
        ...(disaster && { activeMayBeUnreadable: true }),
        ...(name === 'dreame' && { sourceLayout: withoutDreameToken }),
        ...(transfer
          ? {
              prepare: async (target: string) => {
                // Reapply the safety policy to imported data before it can be activated.
                await prepareTransferData(name, target);
                if (name === 'camera') await validateLocalCameraAuthorization(target);
                if (name === 'dreame') await restoreWithoutDreameAccount(target);
              },
            }
          : name === 'dreame'
            ? { prepare: restoreWithoutDreameAccount }
            : {}),
      });
    }
    await commitRestore(entries);
  } catch (error) {
    recovery.markFailed(targets);
    await recovery.check(false, true);
    if (recovery.report.status !== 'clear')
      throw rejected('Restore failed and recovery is pending. See Manage.cmd restore-recovery.');
    throw error;
  }
  try {
    await finishRestore();
  } catch {
    recovery.markCleanupPending(targets);
  }
  const readiness = await Promise.all(
    plan.map(async ({ name, current, candidate, verified }) => {
      const ready = transfer || current?.desired !== 'running' || (await lifecycle.resume(name, candidate, verified));
      await event(name, 'restore', ready ? 'ready' : 'restartPending');
      return ready;
    }),
  );
  const restartPending = targets.filter((_, index) => !readiness[index]);
  const currentVersion = plan.filter(item => item.replaced).map(item => item.name);
  return {
    restored: targets,
    safetyBackupId: point?.id ?? null,
    ...(restartPending.length && { restartPending }),
    ...(currentVersion.length && { currentVersion }),
    ...(disaster && { recoveryCopyId: preserved?.id ?? null }),
    reauthenticate: targets.filter(name => name === 'dreame' || (transfer && name === 'aircare')),
    ...(transfer && { transfer: true, stopped: targets, verifyConnections: targets }),
  };
}

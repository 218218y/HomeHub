import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { codeDir, exists, generation } from './paths.mts';
import { trustedRelease as verifyRelease } from './release-trust.mts';
import { copyRelease, repairRelease } from './release-store.mts';
import { assertFree, isolatedRegistry } from './processes.mts';
import { legacySource, snapshotData, validateSnapshot } from './data.mts';
import { manageBackups } from './backup-store.mts';
import {
  dataLayout,
  generationSchema,
  migrationPlan,
  prepareGeneration,
  releaseDataSchema,
  requireDataSchema,
  requireGeneration,
} from './data-schema.mts';
import * as schemaHooks from './data-migrations.mts';
import { keepActiveDreameAccount, withoutDreameToken } from './dreame-data.mts';
import { carrySafetyState, voicePackRequestOpen } from './safety-state.mts';
import { event } from './events.mts';
import { metadata, save, state } from './state.mts';
import { rejected } from './operation-coordinator.mts';
import type { ComponentState, VersionPointer } from './component-state.mts';
import type { ReleaseIdentity } from './release-contract.mts';
import type { ComponentId, Registry } from './runtime-contract.mts';
import { componentSpec } from './runtime-contract.mts';
import type { SnapshotSpec } from './schema-contract.mts';
import type { TransactionManager } from './transaction-manager.mts';
import type { HealthMonitor } from './health-monitor.mts';

type StartOptions = { probe?: true; stable?: true };
export type TransitionOptions = {
  desired?: ComponentState['desired'];
  snapshotSchema?: number;
  systemRestore?: boolean;
  // Disaster recovery may replace a generation that can no longer be read.
  activeMayBeUnreadable?: boolean;
  forceStopped?: boolean;
  sourceLayout?: (spec: SnapshotSpec) => SnapshotSpec;
  prepare?: (target: string) => Promise<void>;
};
interface Services {
  registry: Registry;
  runMaintenance<T>(ids: ComponentId[], action: string, task: () => Promise<T>): Promise<T>;
  start(
    id: ComponentId,
    pointer: VersionPointer,
    record?: ReleaseIdentity,
    config?: Registry,
    options?: StartOptions,
  ): Promise<void>;
  stop(id: ComponentId): Promise<unknown>;
  isRunning(id: ComponentId): boolean;
  transactions: TransactionManager;
  healthState: HealthMonitor;
}

export function startupReason(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Port conflict') return 'portConflict';
  return /^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(message) ? message : 'startupFailed';
}

export function createLifecycle({
  registry,
  runMaintenance,
  start,
  stop,
  isRunning,
  transactions,
  healthState,
}: Services) {
  const idValue = () => crypto.randomUUID().replaceAll('-', '');

  async function repair(id: ComponentId, source: string) {
    return runMaintenance([id], 'repair', async () => {
      const current = await state(id);
      if (!current) throw rejected('Component is missing');
      const { repaired, record } = await repairRelease(id, current.active.buildId, source, () => stop(id));
      if (!repaired) return { repaired, buildId: record.buildId };
      healthState.clearFailure(id);
      if (current.desired === 'running') {
        try {
          await start(id, current.active, record);
        } catch (error) {
          healthState.fail(id, startupReason(error));
          await event(id, 'repair', 'restartPending');
          return { repaired, buildId: record.buildId, restartPending: true };
        }
      }
      await event(id, 'repair', 'completed');
      return { repaired, buildId: record.buildId };
    });
  }

  async function preflight(id: ComponentId, candidate: VersionPointer, record: ReleaseIdentity) {
    if (record.offlinePreflight !== 1)
      throw rejected('The selected build lacks isolated startup support. Choose a current package.');
    try {
      await start(id, candidate, record, await isolatedRegistry(registry, id), { probe: true });
    } catch (error) {
      const reason = startupReason(error);
      await event(id, 'preflight', reason, 'error');
      throw rejected('The new build failed isolated startup: ' + reason);
    }
  }

  async function resume(id: ComponentId, active: VersionPointer, verified: ReleaseIdentity) {
    healthState.clearFailure(id);
    try {
      await start(id, active, verified, registry, { stable: true });
    } catch (error) {
      healthState.fail(id, startupReason(error));
      await event(id, 'activate', 'restartPending');
      return false;
    }
    return true;
  }

  async function verifyTrial(id: ComponentId, active: VersionPointer) {
    const record: ReleaseIdentity = await verifyRelease(codeDir(id, active.buildId), id);
    const source = generation(id, active.generation);
    const candidate = { buildId: active.buildId, generation: idValue() };
    const target = generation(id, candidate.generation);
    const schema = releaseDataSchema(record);
    await requireGeneration(source, record);
    try {
      const layout = requireDataSchema(componentSpec(registry, id), record);
      const validate = schemaHooks.validatorFor(id, schema);
      await snapshotData(layout, source, target, validate);
      await prepareGeneration(target, schema, schema);
      await preflight(id, candidate, record);
      await validateSnapshot(layout, target, validate);
    } finally {
      await fs.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  }

  async function transition(
    id: ComponentId,
    old: ComponentState | null,
    candidate: VersionPointer,
    verified: ReleaseIdentity,
    snapshot: string | null,
    options: TransitionOptions = {},
  ) {
    // The active pointer remains committed to the old build until the candidate has passed health validation.
    if (verified.offlinePreflight !== 1)
      throw rejected('The selected build lacks isolated startup support. Choose a current package.');
    await transactions.begin(id, old?.active ?? null, candidate);
    let stopped = false;
    const desired = options.forceStopped ? 'stopped' : old?.desired || options.desired || 'running';
    try {
      await stop(id);
      stopped = true;
      const target = generation(id, candidate.generation);
      const spec = componentSpec(registry, id);
      const targetLayout = requireDataSchema(spec, verified);
      const targetSchema = releaseDataSchema(verified);
      const sourceSchema = snapshot ? (options.snapshotSchema ?? (await generationSchema(snapshot))) : targetSchema;
      const migrations = schemaHooks.dataMigrations.get(id);
      migrationPlan(sourceSchema, targetSchema, migrations);
      if (snapshot) {
        const sourceLayout = dataLayout(spec, sourceSchema);
        await snapshotData(options.sourceLayout?.(sourceLayout) ?? sourceLayout, snapshot, target);
      } else await fs.mkdir(target, { recursive: true });
      if (options.prepare) await options.prepare(target);
      // Decided here, after the engine stopped and after any caller preparation, so
      // no rollback, restore or transfer path can publish historical safety state.
      const active = old && generation(id, old.active.generation);
      let history: 'known' | 'unknown' = 'known';
      if (snapshot && active && resolve(snapshot) !== resolve(active)) {
        history = await carrySafetyState(id, target, {
          active,
          mayBeUnreadable: options.activeMayBeUnreadable === true,
        });
      } else if (snapshot && !old && options.systemRestore)
        history = await carrySafetyState(id, target, { active: null });
      // An engine that predates the voice journal would send a second install over a running one.
      if (
        id === 'dreame' &&
        snapshot &&
        old &&
        history === 'known' &&
        verified.voiceHold !== 1 &&
        (await voicePackRequestOpen(target))
      ) {
        throw rejected(
          'A voice pack requested in the last ten minutes may still be installing, and this older version cannot tell. Try again in ten minutes or choose a newer version.',
        );
      }
      const validate = schemaHooks.validatorFor(id, targetSchema);
      await prepareGeneration(
        target,
        sourceSchema,
        targetSchema,
        migrations,
        snapshot
          ? directory => validateSnapshot(targetLayout, directory, validate)
          : id === 'camera'
            ? undefined
            : validate,
      );
      await preflight(id, candidate, verified);
      await validateSnapshot(targetLayout, target, validate);
      await save(id, { active: candidate, previous: old?.active || null, desired });
    } catch (error) {
      if (!options.systemRestore && stopped && old?.desired === 'running') {
        try {
          await start(id, old.active);
        } catch {
          healthState.fail(id, 'rollbackRestartFailed');
          await event(id, 'rollback', 'restartPending');
          await transactions.finish(id);
          throw rejected('Activation failed. Previous version remains selected and restart is pending.');
        }
      }
      if (!options.systemRestore) await transactions.finish(id);
      if (!options.systemRestore) await event(id, 'activate', old ? 'rolledBack' : 'failed', 'error');
      if (error instanceof Error && 'expose' in error && error.expose) throw error;
      const outcome = options.systemRestore
        ? ''
        : old
          ? ' The previous build and data were restored.'
          : ' No release was selected.';
      throw rejected('Activation failed (' + startupReason(error) + ').' + outcome);
    }
    await transactions.finish(id);
    healthState.clearFailure(id);
    return !options.systemRestore && desired === 'running'
      ? { restartPending: !(await resume(id, candidate, verified)) }
      : { restartPending: false };
  }

  async function update(id: ComponentId, source: string, requireInstalled: boolean) {
    return runMaintenance([id], 'update', async () => {
      const current = await state(id);
      if (requireInstalled && !current) throw rejected('Component is missing. Use Install.cmd.');
      if (!current) {
        await assertFree(id, registry.ports).catch(() => {
          throw rejected('Port conflict. Check legacy services with Manage.cmd doctor.');
        });
        if ((await legacySource(id)).length)
          throw rejected('Legacy data found. Use Manage.cmd migrate for the first activation.');
      }
      const record: ReleaseIdentity = await copyRelease(id, source);
      if (current?.active.buildId === record.buildId) return { unchanged: true, buildId: record.buildId };
      // After an uninstall the state and data remain while the files of the active build are gone.
      // The data's own marker then says which schema it has, so a newer package can take it over.
      const sourceManifest = !current
        ? record
        : (await exists(codeDir(id, current.active.buildId)))
          ? await metadata(codeDir(id, current.active.buildId))
          : { dataSchema: await generationSchema(generation(id, current.active.generation)) };
      requireDataSchema(componentSpec(registry, id), record);
      const from = current && generation(id, current.active.generation);
      if (from) {
        requireDataSchema(componentSpec(registry, id), sourceManifest);
        await requireGeneration(from, sourceManifest);
      }
      migrationPlan(releaseDataSchema(sourceManifest), releaseDataSchema(record), schemaHooks.dataMigrations.get(id));
      const candidate = { buildId: record.buildId, generation: idValue() };
      if (current?.desired === 'running') {
        const smoke = { ...candidate, generation: idValue() };
        try {
          const folder = generation(id, smoke.generation);
          await fs.mkdir(folder, { recursive: true });
          const schema = releaseDataSchema(record);
          await prepareGeneration(folder, schema, schema);
          await preflight(id, smoke, record);
        } finally {
          await fs.rm(generation(id, smoke.generation), { recursive: true, force: true });
        }
      }
      const { restartPending } = await transition(id, current, candidate, record, from);
      await event(id, current ? 'update' : 'install', restartPending ? 'restartPending' : 'ready');
      return { version: record.version, buildId: record.buildId, ...(restartPending && { restartPending }) };
    });
  }

  async function change(id: ComponentId, action: 'start' | 'stop' | 'restart') {
    return runMaintenance([id], action, async () => {
      const current = await state(id);
      if (!current) throw rejected('Component is missing');
      if (action === 'stop') {
        await save(id, { ...current, desired: 'stopped' });
        await stop(id);
        healthState.clearFailure(id);
      } else {
        if (action === 'restart') await stop(id);
        await save(id, { ...current, desired: 'running' });
        healthState.clearFailure(id);
        if (!isRunning(id)) {
          try {
            await start(id, current.active);
          } catch (error) {
            const reason = startupReason(error);
            healthState.fail(id, reason);
            await event(id, action, reason, 'error');
            throw rejected(reason === 'portConflict' ? 'Port conflict' : 'Startup failed. Retry scheduled.');
          }
        }
      }
      await event(id, action, 'completed');
      return { desired: action === 'stop' ? 'stopped' : 'running' };
    });
  }

  async function rollback(id: ComponentId, mode?: string) {
    if (mode && mode !== 'code-only') throw rejected('Invalid rollback mode');
    return runMaintenance([id], 'rollback', async () => {
      const current = await state(id);
      if (!current?.previous) throw rejected('No previous release is available');
      const record: ReleaseIdentity = await verifyRelease(codeDir(id, current.previous.buildId), id);
      const spec = componentSpec(registry, id);
      if (id === 'dreame' && releaseDataSchema(record) < spec.dataSchema) {
        throw rejected('Dreame rollback requires a build that supports account revocation.');
      }
      requireDataSchema(spec, record);
      const candidate = { buildId: current.previous.buildId, generation: idValue() };
      let snapshot = current.previous;
      if (mode === 'code-only') {
        const active: ReleaseIdentity = await verifyRelease(codeDir(id, current.active.buildId), id);
        if (
          record.offlinePreflight !== 1 ||
          !Number.isInteger(record.dataSchema) ||
          record.dataSchema !== active.dataSchema
        ) {
          throw rejected('Code-only rollback requires matching declared data schemas and offline preflight');
        }
        snapshot = current.active;
      }
      const source = generation(id, snapshot.generation);
      await requireGeneration(source, record);
      const point = await manageBackups(backups => backups.create(registry, [id]));
      const { restartPending } = await transition(
        id,
        current,
        candidate,
        record,
        source,
        id === 'dreame' && mode !== 'code-only'
          ? {
              sourceLayout: withoutDreameToken,
              prepare: target => keepActiveDreameAccount(target, generation(id, current.active.generation)),
            }
          : undefined,
      );
      await event(id, 'rollback', restartPending ? 'restartPending' : 'ready');
      return {
        version: record.version,
        buildId: record.buildId,
        safetyBackupId: point.id,
        ...(restartPending && { restartPending }),
      };
    });
  }

  async function migrate(id: ComponentId, sourcePackage: string, sourceDirectory?: string, engineConfig?: string) {
    return runMaintenance([id], 'migrate', async () => {
      if (await state(id)) throw rejected('Migration requires a component without an active HomeHub release');
      const sources = sourceDirectory ? [resolve(sourceDirectory)] : await legacySource(id);
      if (sources.length !== 1) throw rejected('Choose the legacy data directory explicitly');
      await assertFree(id, registry.ports).catch(() => {
        throw rejected('Stop the legacy launcher and service before migration');
      });
      const [source] = sources;
      if (!source) throw rejected('Legacy data directory is missing');
      const stat = await fs.stat(source);
      if (!stat.isDirectory()) throw rejected('Legacy data directory is missing');
      const spec = dataLayout(componentSpec(registry, id), 1);
      if (spec.database && !(await exists(join(source, spec.database))))
        throw rejected('Legacy SQLite database is missing');
      if (id === 'camera' && !engineConfig) throw rejected('Supply the legacy go2rtc.yaml path');
      const verified: ReleaseIdentity = await copyRelease(id, sourcePackage);
      if (id === 'dreame' && (await exists(join(source, 'session.dpapi')))) {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const path = join(source, 'session.dpapi');
        await promisify(execFile)(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            [
              "$ErrorActionPreference='Stop'",
              'Add-Type -AssemblyName System.Security',
              '$blob=[IO.File]::ReadAllBytes($env:HOMEHUB_DPAPI_PROBE)',
              '$value=[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
              '[Array]::Clear($value,0,$value.Length)',
            ].join('; '),
          ],
          { windowsHide: true, timeout: 10000, env: { ...process.env, HOMEHUB_DPAPI_PROBE: path } },
        ).catch(() => {
          throw rejected('The Dreame vault requires the original Windows account.');
        });
      }
      const { restartPending } = await transition(
        id,
        null,
        { buildId: verified.buildId, generation: idValue() },
        verified,
        source,
        {
          snapshotSchema: 1,
          ...(id === 'camera' &&
            engineConfig && {
              prepare: (target: string) => fs.copyFile(resolve(engineConfig), join(target, 'go2rtc.yaml')),
              sourceLayout: (spec: SnapshotSpec) => ({
                ...spec,
                requiredPersistent: (spec.requiredPersistent ?? []).filter(name => name !== 'go2rtc.yaml'),
              }),
            }),
        },
      );
      await event(id, 'migrate', restartPending ? 'restartPending' : 'ready');
      return { id, version: verified.version, ...(restartPending && { restartPending }) };
    });
  }

  return { repair, transition, update, change, rollback, migrate, resume, verifyTrial };
}

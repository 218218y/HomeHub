import { promises as fs } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeDir, data, exists, generation, install, local, optional, pipe, registry as loadRegistry, runtime, safeId, stateDir } from './paths.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { copyRelease, repairRelease } from './release-store.mjs';
import { alive, assertFree, health, isolatedRegistry, listeners, startGroup, stopGroup, verifyStable, waitHealthy } from './processes.mjs';
import { legacySource, recoverShortcuts, shortcutFiles, snapshotData } from './data.mjs';
import { rpcServer } from './rpc.mjs';
import { gatewayAccess, gatewaySettings, gatewayTls } from './gateway-access.mjs';
import { listenGateway } from './gateway.mjs';
import { gatewayHost } from './gateway-host.mjs';
import { lanPage } from './gateway-policy.mjs';
import { operations } from './operations.mjs';
import { automaticBackups, backupPolicy, freeMiB } from './backup-policy.mjs';
import { backupRoot, listBackups, manageBackups, recoveryCopies } from './backup-store.mjs';
import { generationSchema, migrationPlan, prepareGeneration, releaseDataSchema, requireDataSchema, requireGeneration } from './data-schema.mjs';
import { recoverDirectory } from './directory-replacement.mjs';
import { recoverRestore, restoreRecord } from './restore-journal.mjs';
import { restoreBackup } from './restore-service.mjs';
import { processEvents } from './diagnostics.mjs';
import { fault, faults, publicFault, recordFault } from './faults.mjs';
import { HealthMonitor, recoveryDecision } from './health-monitor.mts';
import { OperationCoordinator, rejected } from './operation-coordinator.mts';
import { RestoreCoordinator } from './restore-coordinator.mts';
import { beginTransaction, endTransaction, event, events, init, metadata, pendingTransaction, save, state, token } from './state.mjs';

const registry = await loadRegistry();
const ids = Object.keys(registry.apps);
const platformBuildId = basename(runtime);
let trial = process.env.HOMEHUB_PLATFORM_TRIAL === platformBuildId;
const webToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
const groups = new Map();
const dataMigrations = new Map();
const idValue = () => crypto.randomUUID().replaceAll('-', '');
const healthState = new HealthMonitor();
const restoreState = new RestoreCoordinator(ids, {
  load: () => restoreRecord(ids),
  recover: record => recoverRestore(record, stop),
  async recovered(id, restart) {
    healthState.clearFailure(id);
    await event(id, 'recovery', 'restoreReverted').catch(() => {});
    if (restart) {
      const original = await state(id).catch(() => null);
      if (original?.desired === 'running') await start(id, original.active).catch(() => healthState.fail(id, 'rollbackRestartFailed'));
    }
  },
});
const coordinator = new OperationCoordinator(id => restoreState.holds(id));
let lanAccess;
let maintenance;
let nextJournalRead = 0;
let journalReported = false;
let nextBackupCheck = 0;
let backupScheduler = { status: 'disabled' };
let automaticPolicy;
let automaticRunning = false;
async function reportFailure(error, action, component, id) {
  const record = fault(error, action, component, id);
  const result = publicFault(error, record);
  try { await recordFault(record); }
  catch {
    await event('system', 'diagnostics', 'faultJournalUnavailable').catch(() => {});
    result.error = (error.expose ? error.message + ' ' : 'Operation failed. ') + 'The diagnostics journal is unavailable.';
    delete result.errorId;
  }
  return result;
}
function validate(id) {
  if (!ids.includes(id)) throw rejected('Unknown component');
}
async function heartbeat(id, group) {
  if (id === 'dreame') {
    await fs.writeFile(join(group.dataDir, 'supervisor-heartbeat'), group.app.pid + ' ' + Date.now() + '\n');
  }
}
async function describe(id, rows) {
  const spec = registry.apps[id];
  let invalid = false;
  const current = await state(id).catch(() => { invalid = true; return null; });
  const group = groups.get(id);
  const port = registry.ports[id];
  const occupant = rows?.find(row => row.protocol === 'TCP' && row.port === port);
  const processId = alive(group?.app) ? group.app.pid : null;
  const active = current && await metadata(codeDir(id, current.active.buildId)).catch(() => null);
  const previous = current?.previous && await metadata(codeDir(id, current.previous.buildId)).catch(() => null);
  const desired = current?.desired ?? null;
  const { engineReady, ...health } = healthState.describe(id, { desired, processId, portsKnown: rows !== null,
    occupantPid: occupant?.pid ?? null, invalid, recoveryHeld: restoreState.holds(id), inMaintenance: coordinator.inMaintenance(id) });
  return {
    id, label: spec.label, url: local(port) + spec.page, port, ...health,
    desired, processId, active, previous: previous || null, startedAt: group?.startedAt || null,
    ...(id === 'camera' && { dependency: { id: 'go2rtc', port: registry.ports.go2rtc,
      version: registry.go2rtc.version, processId: alive(group?.engine) ? group.engine.pid : null,
      ready: Boolean(engineReady && alive(group?.engine)) } }),
  };
}

async function status() {
  const rows = await listeners().catch(() => null);
  return { apiVersion: 1, platformBuildId, supervisorProcessId: process.pid, lan: lan.status(), automaticBackup: backupScheduler,
    restoreRecovery: restoreState.report, operationJournal: maintenance?.status() ?? 'journalUnavailable',
    apps: await Promise.all(ids.map(id => describe(id, rows))) };
}

async function support() {
  const system = await status();
  return {
    apiVersion: 1, createdAt: new Date().toISOString(),
    apps: system.apps.map(({ id, status, desired, reason, readiness, liveness, active }) =>
      ({ id, status, desired, reason, readiness, liveness, version: active?.version, buildId: active?.buildId })),
    automaticBackup: { status: backupScheduler.status },
    restoreRecovery: system.restoreRecovery, operationJournal: system.operationJournal,
    lan: { enabled: system.lan.enabled, listening: system.lan.listening, error: system.lan.error },
    processes: await processEvents(),
    faults: (await faults().catch(() => [])).slice(-40),
  };
}

function lanTarget(id) {
  const group = groups.get(id);
  if (coordinator.closing || restoreState.holds(id) || !alive(group?.app) || group.release.gatewayPath !== 1 ||
      !healthState.isReady(id) || coordinator.inMaintenance(id)) return null;
  return local(registry.ports[id]);
}
const lan = gatewayHost(async requested => {
  const config = await optional(join(data, 'lan.json'), null);
  requested(config?.enabled === true);
  lanAccess ??= await gatewayAccess(data);
  return gatewaySettings(config, Object.values(registry.ports));
}, settings => gatewayTls(data, settings.hostname), (settings, tls) =>
  listenGateway({ ...settings, homeOrigin: local(registry.ports.hub) }, data, lanAccess, {
    target: lanTarget,
    status: async permitted => {
      const rows = await listeners().catch(() => null);
      return Promise.all(permitted.map(async id => {
        const { label, status, readiness } = await describe(id, rows);
        return { id, label, status, available: readiness === true && Boolean(lanTarget(id)), url: lanPage(id) };
      }));
    },
  }, tls), () => lanAccess?.shutdown(), outcome => { void event('system', 'lan', outcome).catch(() => {}); });

async function platformIsTrial() {
  if (trial) trial = (await fs.readFile(join(install, 'platform.active'), 'utf8').catch(() => '')).trim() !== platformBuildId;
  return trial;
}
async function stop(id) {
  const group = groups.get(id);
  const result = await stopGroup(id, group);
  groups.delete(id);
  healthState.forget(id);
  if (result?.forced && group.release.gracefulStop === 1) await event(id, 'shutdown', 'forced').catch(() => {});
}
async function start(id, active, verified, config = registry, options = {}) {
  const directory = codeDir(id, active.buildId);
  await recoverDirectory(directory, async path => (await verifyRelease(path, id)).buildId === active.buildId);
  const record = verified || await verifyRelease(directory, id);
  if (record.buildId !== active.buildId) throw new Error('Release metadata disagrees with active pointer');
  const folder = generation(id, active.generation);
  await requireGeneration(folder, record);
  const group = await startGroup(id, config, record, directory, folder, webToken, options.probe === true);
  if (!options.probe) {
    group.startedAt = new Date().toISOString();
    groups.set(id, group);
  }
  try {
    const health = await waitHealthy(id, config, group);
    if (!options.probe) {
      await heartbeat(id, group);
      if (options.stable) await verifyStable(id, config, group);
      group.stableSince = Date.now();
      healthState.record(id, health);
    }
  } catch (error) {
    if (!options.probe) await stop(id);
    throw error;
  } finally {
    if (options.probe) await stopGroup(id, group);
  }
}

async function supervisorTick() {
  let rows;
  for (const id of ids) {
    if (!coordinator.canReconcile(id)) continue;
    void coordinator.run([id], 'reconcile', async () => {
      const current = await state(id);
      if (!current || current.desired !== 'running') return;
      const group = groups.get(id);
      if (alive(group?.app) && (id !== 'camera' || alive(group.engine))) {
        const owners = await (rows ??= listeners().catch(() => null));
        if (!owners) {
          healthState.record(id, { live: null, ready: null, reason: 'networkOwnershipUnavailable' });
          return;
        }
        const result = await health(id, registry, group, owners);
        healthState.record(id, result);
        if (result.ready) {
          group.stableSince ??= Date.now();
          if (Date.now() - group.stableSince >= 60000) healthState.clearFailure(id);
        } else group.stableSince = null;
        group.healthWindow = recoveryDecision(group.healthWindow, result, Date.now());
        if (group.healthWindow.restart) {
          await stop(id);
          healthState.fail(id, result.reason);
          await event(id, 'watchdog', result.reason);
          return;
        }
        await heartbeat(id, group);
        return;
      }
      if (group) {
        await stop(id);
        healthState.fail(id, 'processExited');
        await event(id, 'watchdog', 'processExited');
        return;
      }
      if (healthState.isBackoff(id)) return;
      try {
        await start(id, current.active);
        await event(id, 'watchdog', 'started');
      } catch (error) {
        const reason = startupReason(error);
        healthState.fail(id, reason);
        await event(id, 'watchdog', reason);
      }
    }).catch(() => event(id, 'watchdog', 'reconcileFailed').catch(() => {}));
  }
}

function startupReason(error) {
  if (error.message === 'Port conflict') return 'portConflict';
  return /^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(error.message) ? error.message : 'startupFailed';
}

async function repair(id, source) {
  return coordinator.run([id], 'repair', async () => {
    const current = await state(id);
    if (!current) throw rejected('Component is missing');
    const { repaired, record } = await repairRelease(id, current.active.buildId, source, () => stop(id));
    if (!repaired) return { repaired, buildId: record.buildId };
    healthState.clearFailure(id);
    if (current.desired === 'running') {
      try { await start(id, current.active, record); }
      catch (error) {
        healthState.fail(id, startupReason(error));
        await event(id, 'repair', 'restartPending');
        return { repaired, buildId: record.buildId, restartPending: true };
      }
    }
    await event(id, 'repair', 'completed');
    return { repaired, buildId: record.buildId };
  });
}

async function preflight(id, candidate, record) {
  try { await start(id, candidate, record, await isolatedRegistry(registry, id), { probe: true }); }
  catch (error) {
    const reason = startupReason(error);
    await event(id, 'preflight', reason);
    throw rejected('The new build failed isolated startup: ' + reason);
  }
}

async function transition(id, old, candidate, verified, snapshot, options = {}) {
  // The active pointer remains committed to the old build until the candidate has passed health validation.
  const prior = await pendingTransaction(id);
  if (prior) throw rejected('An interrupted transition needs supervisor recovery');
  await beginTransaction(id, { from: old?.active || null, candidate, at: new Date().toISOString() });
  let started = false;
  let stopped = false;
  try {
    await stop(id);
    stopped = true;
    const target = generation(id, candidate.generation);
    await fs.mkdir(target, { recursive: true });
    const targetSchema = releaseDataSchema(verified);
    const sourceSchema = snapshot ? options.snapshotSchema ?? await generationSchema(snapshot) : targetSchema;
    migrationPlan(sourceSchema, targetSchema, dataMigrations.get(id));
    if (snapshot) await snapshotData(registry.apps[id], snapshot, target);
    if (options.prepare) await options.prepare(target);
    await prepareGeneration(target, sourceSchema, targetSchema, dataMigrations.get(id));
    if (verified.offlinePreflight === 1) await preflight(id, candidate, verified);
    const desired = old?.desired || options.desired || 'running';
    if (desired === 'running') {
      await start(id, candidate, verified, registry, { stable: Boolean(old) });
      started = true;
    }
    await save(id, { active: candidate, previous: old?.active || null, desired });
  } catch (error) {
    if (started) await stop(id);
    if (!options.systemRestore && stopped && old?.desired === 'running') {
      try { await start(id, old.active); }
      catch {
        healthState.fail(id, 'rollbackRestartFailed');
        await event(id, 'rollback', 'restartPending');
        await endTransaction(id);
        throw rejected('Activation failed. Previous version remains selected and restart is pending.');
      }
    }
    if (!options.systemRestore) await endTransaction(id);
    if (!options.systemRestore) await event(id, 'activate', old ? 'rolledBack' : 'failed');
    if (error.expose) throw error;
    const outcome = options.systemRestore ? '' : old ? ' The previous build and data were restored.' : ' No release was selected.';
    throw rejected('Activation failed (' + startupReason(error) + ').' + outcome);
  }
  await endTransaction(id);
  healthState.clearFailure(id);
}

async function update(id, source, requireInstalled) {
  return coordinator.run([id], 'update', async () => {
    const current = await state(id);
    if (requireInstalled && !current) throw rejected('Component is missing. Use Install.cmd.');
    if (!current) {
      await assertFree(id, registry.ports).catch(() => { throw rejected('Port conflict. Check legacy services with Manage.cmd doctor.'); });
      if ((await legacySource(id)).length) throw rejected('Legacy data found. Use Manage.cmd migrate for the first activation.');
    }
    const record = await copyRelease(id, source);
    if (current?.active.buildId === record.buildId) return { unchanged: true, buildId: record.buildId };
    const sourceManifest = current ? await metadata(codeDir(id, current.active.buildId)) : record;
    requireDataSchema(registry.apps[id], record);
    const from = current && generation(id, current.active.generation);
    if (from) await requireGeneration(from, sourceManifest);
    migrationPlan(releaseDataSchema(sourceManifest), releaseDataSchema(record), dataMigrations.get(id));
    const candidate = { buildId: record.buildId, generation: idValue() };
    if (record.offlinePreflight !== 1 || current?.desired === 'running') {
      const smoke = { ...candidate, generation: idValue() };
      try {
        const folder = generation(id, smoke.generation);
        await fs.mkdir(folder, { recursive: true });
        const schema = releaseDataSchema(record);
        await prepareGeneration(folder, schema, schema);
        await preflight(id, smoke, record);
      }
      finally { await fs.rm(generation(id, smoke.generation), { recursive: true, force: true }); }
    }
    await transition(id, current, candidate, record, from);
    await event(id, current ? 'update' : 'install', 'ready');
    return { version: record.version, buildId: record.buildId };
  });
}

async function change(id, action) {
  return coordinator.run([id], action, async () => {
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
      if (!alive(groups.get(id)?.app)) {
        try { await start(id, current.active); }
        catch (error) {
          const reason = startupReason(error);
          healthState.fail(id, reason);
          await event(id, action, reason);
          throw rejected(error.message === 'Port conflict' ? 'Port conflict' : 'Startup failed. Retry scheduled.');
        }
      }
    }
    await event(id, action, 'completed');
    return { desired: action === 'stop' ? 'stopped' : 'running' };
  });
}

async function rollback(id, mode) {
  if (mode && mode !== 'code-only') throw rejected('Invalid rollback mode');
  return coordinator.run([id], 'rollback', async () => {
    const current = await state(id);
    if (!current?.previous) throw rejected('No previous release is available');
    const record = await verifyRelease(codeDir(id, current.previous.buildId), id);
    requireDataSchema(registry.apps[id], record);
    const candidate = { buildId: current.previous.buildId, generation: idValue() };
    if (mode === 'code-only') {
      const active = await verifyRelease(codeDir(id, current.active.buildId), id);
      if (record.offlinePreflight !== 1 || !Number.isInteger(record.dataSchema) || record.dataSchema !== active.dataSchema) {
        throw rejected('Code-only rollback requires matching declared data schemas and offline preflight');
      }
    }
    const point = await manageBackups(backups => backups.create(registry, [id]));
    const snapshot = mode === 'code-only' ? current.active : current.previous;
    await transition(id, current, candidate, record, generation(id, snapshot.generation));
    await event(id, 'rollback', 'ready');
    return { version: record.version, buildId: record.buildId, safetyBackupId: point.id };
  });
}

async function scheduleBackup() {
  if (!automaticPolicy || automaticRunning || nextBackupCheck > Date.now() || coordinator.closing) return;
  nextBackupCheck = Date.now() + 60000;
  automaticRunning = true;
  try {
    const [{ date: latest } = {}] = await automaticBackups(backupRoot);
    const next = latest && latest + automaticPolicy.intervalHours * 3600000;
    if (next > Date.now()) {
      backupScheduler = { status: 'scheduled', nextAt: new Date(next).toISOString() };
      return;
    }
    if (await freeMiB(data) < automaticPolicy.minimumFreeMiB) {
      backupScheduler = { status: 'insufficientSpace' };
      return;
    }
    // Let installations and other maintenance finish before starting the snapshot.
    if (coordinator.hasMaintenance || !(await Promise.all(ids.map(state))).some(Boolean)) {
      nextBackupCheck = Date.now() + 5000;
      return;
    }
    await coordinator.run(ids, 'backup-auto', () => manageBackups(async backups => {
      backupScheduler = { status: 'running' };
      const saved = await backups.create(registry, ids, false, true);
      const removed = await backups.prune(automaticPolicy.keep);
      backupScheduler = { status: 'scheduled', lastBackupId: saved.id, removed: removed.length,
        nextAt: new Date(Date.parse(saved.createdAt) + automaticPolicy.intervalHours * 3600000).toISOString() };
    }));
  } catch {
    backupScheduler = { status: 'failed' };
    await event('system', 'backup-auto', 'failed').catch(() => {});
  } finally { automaticRunning = false; }
}

async function restore(id, backupId, portable = false, disaster = false) {
  if (!safeId(backupId)) throw rejected('Invalid backup ID');
  if (id !== 'all') validate(id);
  return coordinator.run(id === 'all' ? ids : [id], 'restore', () => manageBackups(backups =>
    restoreBackup(registry, backups, { id, backupId, portable, disaster }, transition, restoreState)));
}

async function migrate(id, sourcePackage, sourceDirectory, engineConfig) {
  return coordinator.run([id], 'migrate', async () => {
    if (await state(id)) throw rejected('Migration requires a component without an active HomeHub release');
    const sources = sourceDirectory ? [resolve(sourceDirectory)] : await legacySource(id);
    if (sources.length !== 1) throw rejected('Choose the legacy data directory explicitly');
    await assertFree(id, registry.ports).catch(() => { throw rejected('Stop the legacy launcher and service before migration'); });
    const source = sources[0];
    const stat = await fs.stat(source);
    if (!stat.isDirectory()) throw rejected('Legacy data directory is missing');
    const spec = registry.apps[id];
    if (spec.database && !await exists(join(source, spec.database))) throw rejected('Legacy SQLite database is missing');
    if (id === 'camera' && !engineConfig) throw rejected('Supply the legacy go2rtc.yaml path');
    const verified = await copyRelease(id, sourcePackage);
    if (id === 'dreame' && await exists(join(source, 'session.dpapi'))) {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const path = join(source, 'session.dpapi');
      await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.Security',
        '$blob=[IO.File]::ReadAllBytes($env:HOMEHUB_DPAPI_PROBE)',
        '$value=[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Array]::Clear($value,0,$value.Length)',
      ].join('; ')], { windowsHide: true, timeout: 10000, env: { ...process.env, HOMEHUB_DPAPI_PROBE: path } })
        .catch(() => { throw rejected('The Dreame vault requires the original Windows account.'); });
    }
    const prepare = id === 'camera' ? target => fs.copyFile(resolve(engineConfig), join(target, 'go2rtc.yaml')) : null;
    await transition(id, null, { buildId: verified.buildId, generation: idValue() }, verified, source, { prepare });
    await event(id, 'migrate', 'ready');
    return { id, version: verified.version };
  });
}

async function shortcutSources() {
  const directory = join(data, 'apps', 'dreame');
  const generations = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const current = (await state('dreame'))?.active.generation;
  const sources = generations.filter(entry => entry.isDirectory() && safeId(entry.name))
    .map(entry => ({ id: entry.name, directory: join(directory, entry.name) }));
  const [legacy] = await legacySource('dreame');
  if (legacy) sources.push({ id: 'legacy', directory: legacy });
  return (await Promise.all(sources.map(async source => ({ ...source, files: await shortcutFiles(source.directory),
    active: source.id === current })))).filter(source => source.files.length);
}

async function dreameShortcuts(sourceId) {
  return coordinator.run(['dreame'], 'shortcuts', async () => {
    const sources = await shortcutSources();
    if (!sourceId) return sources.map(({ id, active, files }) => ({ id, active, files: files.length }));
    const source = sources.find(item => item.id === sourceId && !item.active);
    const current = await state('dreame');
    if (!source || !current) throw rejected('Select an older Dreame generation containing shortcuts');
    const verified = await verifyRelease(codeDir('dreame', current.active.buildId), 'dreame');
    let recovered = 0;
    await transition('dreame', current, { ...current.active, generation: idValue() }, verified,
      generation('dreame', current.active.generation), {
        prepare: async target => {
          recovered = await recoverShortcuts(source.directory, target, source.files);
          if (!recovered) throw rejected('The current generation already contains every map in the selected source');
        },
      });
    await event('dreame', 'shortcuts', 'recovered');
    return { recovered };
  });
}

async function dispatch(command, args, mode) {
  const [id, value, third, fourth] = args;
  const webActions = ['start', 'stop', 'restart', 'backup', 'rollback', 'restore'];
  const webAllowed = (action, target) => webActions.includes(action) &&
    (target !== 'hub' || action === 'backup') && (target !== 'all' || action === 'backup');
  if (mode === 'web' && !['status', 'events', 'backups', 'operations', 'queue-operation', 'support'].includes(command) &&
      !webAllowed(command, id)) throw rejected('Forbidden');
  if (await platformIsTrial() && !['ping', 'status', 'support', 'lan-status', 'shutdown'].includes(command)) {
    throw rejected('Platform activation is being verified');
  }
  switch (command) {
    case 'ping': return { supervisor: true };
    case 'status': return status();
    case 'support': return support();
    case 'lan-status': return lan.status();
    case 'lan-account':
      if (!lanAccess) throw rejected('LAN account storage is unavailable');
      try { return await lanAccess.update(id, value, third, fourth); }
      catch (error) {
        throw rejected(/^(Use lan-account|Invalid LAN role|LAN account not found)/.test(error.message) ?
          error.message : 'LAN account operation failed');
      }
    case 'events': return events();
    case 'operations':
      if (!maintenance) throw rejected('Maintenance operations journal is unavailable');
      if (id && !safeId(id)) throw rejected('Invalid operation ID');
      return maintenance.get(id);
    case 'queue-operation':
      if (!maintenance || coordinator.closing) throw rejected('Maintenance operations are unavailable');
      if (!webAllowed(id, value) || (!ids.includes(value) && value !== 'all') ||
          (id === 'restore' ? !safeId(third) : third !== undefined)) throw rejected('Invalid maintenance operation');
      return maintenance.enqueue(id, args.slice(1));
    case 'backups': return listBackups();
    case 'recovery-copies': return recoveryCopies();
    case 'restore-recovery':
      if (!args.length && restoreState.report.status !== 'clear') await restoreState.check();
      return restoreState.report;
    case 'dreame-shortcuts': return dreameShortcuts(id);
    case 'shutdown':
      if (maintenance?.pending() || restoreState.active) throw rejected('Component is busy');
      coordinator.beginShutdown();
      lan.shutdown();
      await coordinator.waitForIdle();
      await Promise.allSettled(ids.map(stop));
      setTimeout(() => process.exit(0), 120);
      return { supervisor: false };
    case 'backup':
    case 'backup-portable':
      if (id !== 'all') validate(id);
      {
        const targets = id === 'all' ? ids : [id];
        return coordinator.run(targets, 'backup', () => manageBackups(backups => backups.create(registry, targets, command === 'backup-portable')));
      }
    case 'restore': return restore(id, value);
    case 'restore-portable': return restore(id, value, true);
    case 'restore-disaster':
      if (third !== 'preserve-original' || (fourth !== undefined && fourth !== 'portable')) {
        throw rejected('Use restore-disaster COMPONENT BACKUP_ID preserve-original [portable].');
      }
      return restore(id, value, fourth === 'portable', true);
    default: validate(id);
  }
  switch (command) {
    case 'install':
    case 'update': return update(id, resolve(value), command === 'update');
    case 'repair': return repair(id, resolve(value));
    case 'start':
    case 'stop':
    case 'restart': return change(id, command);
    case 'rollback': return rollback(id, mode === 'operator' ? value : undefined);
    case 'migrate': return migrate(id, resolve(value), third, fourth);
    default: throw rejected('Unknown operation');
  }
}

async function checkMaintenanceJournal() {
  if (maintenance) return maintenance.flush();
  if (Date.now() < nextJournalRead) return;
  nextJournalRead = Date.now() + 5000;
  try {
    maintenance = await operations(stateDir, (action, args) => dispatch(action, args, 'web'), reportFailure);
  } catch {
    if (!journalReported) {
      journalReported = true;
      await event('system', 'operations', 'journalUnavailable').catch(() => {});
    }
  }
}

await init();
await restoreState.check(true);
try {
  automaticPolicy = backupPolicy(await optional(join(data, 'backup-policy.json'), null));
  if (automaticPolicy) backupScheduler = { status: 'waiting' };
} catch {
  backupScheduler = { status: 'invalidPolicy' };
  await event('system', 'backup-auto', 'invalidPolicy').catch(() => {});
}
await checkMaintenanceJournal();
for (const id of ids) {
  if (restoreState.holds(id)) continue;
  const transaction = await pendingTransaction(id);
  if (!transaction) continue;
  const current = await state(id);
  const committed = current?.active.buildId === transaction.candidate?.buildId &&
    current?.active.generation === transaction.candidate?.generation;
  await event(id, 'recovery', committed ? 'commitRecovered' : 'previousStateKept');
  await endTransaction(id);
}
const server = rpcServer(await token(), webToken, dispatch, reportFailure);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(pipe, resolve);
});
while (!coordinator.closing) {
  void lan.tick();
  if (!await platformIsTrial() && restoreState.report.status === 'clear') void scheduleBackup();
  if (!coordinator.closing) void restoreState.tick();
  await checkMaintenanceJournal();
  await supervisorTick().catch(() => {});
  await delay(2500);
}

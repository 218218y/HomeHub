import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeDir, data, exists, generation, install, local, optional, pipe, registry as loadRegistry, runtime, safeId, stateDir } from './paths.mjs';
import { verify } from './integrity.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { alive, assertFree, health, isolatedRegistry, listeners, startGroup, stopGroup, verifyStable, waitHealthy } from './processes.mjs';
import { legacySource, recoverShortcuts, shortcutFiles, snapshotData } from './data.mjs';
import { rpcServer } from './rpc.mjs';
import { gatewayAccess, gatewaySettings, gatewayTls } from './gateway-access.mjs';
import { listenGateway } from './gateway.mjs';
import { gatewayHost } from './gateway-host.mjs';
import { lanPage } from './gateway-policy.mjs';
import { operations } from './operations.mjs';
import { automaticBackups, backupPolicy, freeMiB } from './backup-policy.mjs';
import { backupAccount, backupRoot, listBackups, manageBackups } from './backup-store.mjs';
import { requireDataSchema } from './data-schema.mjs';
import { beginRestore, finishRestore, recoverRestore } from './restore-journal.mjs';
import { processEvents } from './diagnostics.mjs';
import { fault, faults, publicFault, recordFault } from './faults.mjs';
import { recoveryDecision } from './recovery-policy.mjs';
import { beginTransaction, endTransaction, event, events, init, metadata, pendingTransaction, save, state, token } from './state.mjs';

const registry = await loadRegistry();
const ids = Object.keys(registry.apps);
const platformBuildId = basename(runtime);
let trial = process.env.HOMEHUB_PLATFORM_TRIAL === platformBuildId;
const webToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
const groups = new Map();
const busy = new Map();
const retry = new Map();
const checked = new Map();
const idValue = () => crypto.randomUUID().replaceAll('-', '');
let shuttingDown = false;
let lanAccess;
let maintenance;
let nextBackupCheck = 0;
let backupScheduler = { status: 'disabled' };
let automaticPolicy;
let automaticRunning = false;

function rejected(message) {
  return Object.assign(new Error(message), { expose: true });
}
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
function fail(id, reason) {
  const failures = (retry.get(id)?.failures || 0) + 1;
  const backoff = failures >= 5 ? 300000 : 1000 * (2 ** failures);
  retry.set(id, { failures, next: Date.now() + backoff, reason });
}
async function heartbeat(id, group) {
  if (id === 'dreame') {
    await fs.writeFile(join(group.dataDir, 'supervisor-heartbeat'), group.app.pid + ' ' + Date.now() + '\n');
  }
}
async function exclusive(targets, action, run) {
  const timeout = Date.now() + 32000;
  while (action !== 'reconcile' && targets.some(id => busy.get(id) === 'reconcile') && Date.now() < timeout) {
    await delay(100);
  }
  if (shuttingDown || targets.some(id => busy.has(id))) throw rejected('Component is busy');
  for (const id of targets) busy.set(id, action);
  try { return await run(); }
  finally { for (const id of targets) busy.delete(id); }
}

async function describe(id, rows) {
  const spec = registry.apps[id];
  let invalid = false;
  const current = await state(id).catch(() => { invalid = true; return null; });
  const group = groups.get(id);
  const check = checked.get(id);
  const port = registry.ports[id];
  const occupant = rows?.find(row => row.protocol === 'TCP' && row.port === port);
  const fresh = check && Date.now() - Date.parse(check.time) <= 15000;
  const processId = alive(group?.app) ? group.app.pid : null;
  const active = current && await metadata(codeDir(id, current.active.buildId)).catch(() => null);
  const previous = current?.previous && await metadata(codeDir(id, current.previous.buildId)).catch(() => null);
  let status = 'missing';
  let reason = null;
  if (invalid) { status = 'invalid'; reason = 'stateCheckFailed'; }
  else if (busy.has(id) && busy.get(id) !== 'reconcile') status = 'maintenance';
  else if (occupant && occupant.pid !== processId) status = 'conflict';
  else if (current?.desired === 'stopped') status = 'stopped';
  else if (alive(group?.app)) status = rows && fresh && check.ready ? 'ready' : 'degraded';
  else if (retry.has(id)) status = 'retrying';
  else if (current) status = 'starting';
  if (status === 'conflict') reason = 'portConflict';
  else if (status === 'retrying') reason = retry.get(id).reason;
  else if (status === 'degraded') reason = !rows ? 'networkOwnershipUnavailable' : check && !fresh
    ? 'healthStatusExpired' : check?.reason || 'waitingForHealth';
  return {
    id, label: spec.label, url: local(port) + spec.page, port, status, reason,
    desired: current?.desired || null, processId, active, previous: previous || null,
    checkedAt: check?.time || null, startedAt: group?.startedAt || null,
    liveness: rows && fresh ? check.live ?? null : null, readiness: rows && fresh ? check.ready ?? null : null,
    recovery: retry.has(id) ? { failures: retry.get(id).failures,
      nextAttemptAt: !processId ? new Date(retry.get(id).next).toISOString() : null } : null,
    ...(id === 'camera' && { dependency: { id: 'go2rtc', port: registry.ports.go2rtc,
      version: registry.go2rtc.version, processId: alive(group?.engine) ? group.engine.pid : null,
      ready: Boolean(rows && fresh && check.engine === true && alive(group?.engine)) } }),
  };
}

async function status() {
  const rows = await listeners().catch(() => null);
  return { apiVersion: 1, platformBuildId, supervisorProcessId: process.pid, lan: lan.status(), automaticBackup: backupScheduler,
    apps: await Promise.all(ids.map(id => describe(id, rows))) };
}

async function support() {
  const system = await status();
  return {
    apiVersion: 1, createdAt: new Date().toISOString(),
    apps: system.apps.map(({ id, status, desired, reason, readiness, liveness, active }) =>
      ({ id, status, desired, reason, readiness, liveness, version: active?.version, buildId: active?.buildId })),
    automaticBackup: { status: backupScheduler.status },
    lan: { enabled: system.lan.enabled, listening: system.lan.listening, error: system.lan.error },
    processes: await processEvents(),
    faults: (await faults().catch(() => [])).slice(-40),
  };
}

function lanTarget(id) {
  const group = groups.get(id);
  const check = checked.get(id);
  if (shuttingDown || !alive(group?.app) || group.release.gatewayPath !== 1 || !check?.ready ||
      Date.now() - Date.parse(check.time) > 15000 || (busy.has(id) && busy.get(id) !== 'reconcile')) return null;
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
        const { label, status } = await describe(id, rows);
        return { id, label, status, available: status === 'ready' && Boolean(lanTarget(id)), url: lanPage(id) };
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
  checked.delete(id);
  if (result?.forced && group.release.gracefulStop === 1) await event(id, 'shutdown', 'forced').catch(() => {});
}
async function start(id, active, verified, config = registry, options = {}) {
  const directory = codeDir(id, active.buildId);
  const record = verified || await verifyRelease(directory, id);
  if (record.buildId !== active.buildId) throw new Error('Release metadata disagrees with active pointer');
  const folder = generation(id, active.generation);
  await fs.mkdir(folder, { recursive: true });
  const group = await startGroup(id, config, record, directory, folder, webToken, options.probe === true);
  if (!options.probe) {
    group.startedAt = new Date().toISOString();
    groups.set(id, group);
  }
  try {
    await waitHealthy(id, config, group);
    if (!options.probe) {
      await heartbeat(id, group);
      if (options.stable) await verifyStable(id, config, group);
      group.stableSince = Date.now();
      checked.set(id, { live: true, ready: true, time: new Date().toISOString(), engine: id === 'camera' });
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
    if (busy.has(id) || shuttingDown) continue;
    void exclusive([id], 'reconcile', async () => {
      const current = await state(id);
      if (!current || current.desired !== 'running') return;
      const group = groups.get(id);
      if (alive(group?.app) && (id !== 'camera' || alive(group.engine))) {
        const owners = await (rows ??= listeners().catch(() => null));
        if (!owners) {
          checked.set(id, { live: null, ready: null, reason: 'networkOwnershipUnavailable', time: new Date().toISOString() });
          return;
        }
        const result = await health(id, registry, group, owners);
        checked.set(id, { ...result, time: new Date().toISOString() });
        if (result.ready) {
          group.stableSince ??= Date.now();
          if (Date.now() - group.stableSince >= 60000) retry.delete(id);
        } else group.stableSince = null;
        group.healthWindow = recoveryDecision(group.healthWindow, result, Date.now());
        if (group.healthWindow.restart) {
          await stop(id);
          fail(id, result.reason);
          await event(id, 'watchdog', result.reason);
          return;
        }
        await heartbeat(id, group);
        return;
      }
      if (group) {
        await stop(id);
        fail(id, 'processExited');
        await event(id, 'watchdog', 'processExited');
        return;
      }
      if ((retry.get(id)?.next || 0) > Date.now()) return;
      try {
        await start(id, current.active);
        await event(id, 'watchdog', 'started');
      } catch (error) {
        const reason = startupReason(error);
        fail(id, reason);
        await event(id, 'watchdog', reason);
      }
    }).catch(() => event(id, 'watchdog', 'reconcileFailed').catch(() => {}));
  }
}

function startupReason(error) {
  if (error.message === 'Port conflict') return 'portConflict';
  return /^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(error.message) ? error.message : 'startupFailed';
}

async function copyRelease(id, source) {
  const record = await verifyRelease(source, id).catch(error => {
    if (error.expose) throw error;
    throw rejected('Package integrity verification failed');
  });
  const destination = codeDir(id, record.buildId);
  if (!await exists(destination)) {
    const stage = destination + '.stage-' + idValue();
    await fs.mkdir(dirname(stage), { recursive: true });
    try {
      await fs.cp(source, stage, { recursive: true, errorOnExist: true, force: false });
      await verifyRelease(stage, id);
      await fs.rename(stage, destination);
    } finally { await fs.rm(stage, { recursive: true, force: true }); }
  }
  const installed = await verifyRelease(destination, id);
  if (installed.buildId !== record.buildId ||
      JSON.stringify(installed) !== JSON.stringify(record)) {
    throw rejected('Build ID already belongs to a different package');
  }
  return installed;
}

async function repair(id, source) {
  return exclusive([id], 'repair', async () => {
    const current = await state(id);
    if (!current) throw rejected('Component is missing');
    const record = await verifyRelease(source, id).catch(error => {
      if (error.expose) throw error;
      throw rejected('Repair package integrity verification failed');
    });
    if (current.active.buildId !== record.buildId) throw rejected('Repair requires the package for the active build ID');
    const destination = codeDir(id, record.buildId);
    const installed = await verifyRelease(destination, id).catch(() => null);
    if (installed) {
      if (JSON.stringify(installed) !== JSON.stringify(record)) throw rejected('Build ID already belongs to a different package');
      return { repaired: false, buildId: record.buildId };
    }
    const scratch = destination + '.repair-' + idValue();
    const damaged = destination + '.damaged-' + idValue();
    await fs.mkdir(dirname(destination), { recursive: true });
    let displaced = false;
    try {
      await fs.cp(source, scratch, { recursive: true, errorOnExist: true, force: false });
      await verifyRelease(scratch, id);
      await stop(id);
      const previous = await fs.lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (previous) {
        await fs.rename(destination, damaged);
        displaced = true;
      }
      try { await fs.rename(scratch, destination); }
      catch (error) {
        if (displaced) await fs.rename(damaged, destination);
        throw error;
      }
      retry.delete(id);
      if (current.desired === 'running') {
        try { await start(id, current.active, record); }
        catch (error) {
          fail(id, startupReason(error));
          await event(id, 'repair', 'restartPending');
          return { repaired: true, buildId: record.buildId, restartPending: true };
        }
      }
      await event(id, 'repair', 'completed');
      return { repaired: true, buildId: record.buildId };
    } finally { await fs.rm(scratch, { recursive: true, force: true }); }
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
    if (snapshot) await snapshotData(registry.apps[id], snapshot, target);
    if (options.prepare) await options.prepare(target);
    if (verified.offlinePreflight === 1) await preflight(id, candidate, verified);
    const desired = old?.desired || options.desired || 'running';
    if (desired === 'running') {
      await start(id, candidate, verified, registry, { stable: Boolean(old) });
      started = true;
    }
    await save(id, { active: candidate, previous: old?.active || null, desired });
  } catch (error) {
    if (started) await stop(id);
    if (stopped && old?.desired === 'running') {
      try { await start(id, old.active); }
      catch {
        fail(id, 'rollbackRestartFailed');
        await event(id, 'rollback', 'restartPending');
        await endTransaction(id);
        throw rejected('Activation failed. Previous version remains selected and restart is pending.');
      }
    }
    await endTransaction(id);
    await event(id, 'activate', old ? 'rolledBack' : 'failed');
    if (error.expose) throw error;
    const outcome = old ? 'The previous build and data were restored.' : 'No release was selected.';
    throw rejected('Activation failed (' + startupReason(error) + '). ' + outcome);
  }
  await endTransaction(id);
  retry.delete(id);
}

async function update(id, source, requireInstalled) {
  return exclusive([id], 'update', async () => {
    const current = await state(id);
    if (requireInstalled && !current) throw rejected('Component is missing. Use Install.cmd.');
    if (!current) {
      await assertFree(id, registry.ports).catch(() => { throw rejected('Port conflict. Check legacy services with Manage.cmd doctor.'); });
      if ((await legacySource(id)).length) throw rejected('Legacy data found. Use Manage.cmd migrate for the first activation.');
    }
    const record = await copyRelease(id, source);
    if (current?.active.buildId === record.buildId) return { unchanged: true, buildId: record.buildId };
    const sourceManifest = current ? await metadata(codeDir(id, current.active.buildId)) : record;
    requireDataSchema(registry.apps[id], sourceManifest, record);
    const candidate = { buildId: record.buildId, generation: idValue() };
    if (record.offlinePreflight !== 1 || current?.desired === 'running') {
      const smoke = { ...candidate, generation: idValue() };
      try { await preflight(id, smoke, record); }
      finally { await fs.rm(generation(id, smoke.generation), { recursive: true, force: true }); }
    }
    const from = current && generation(id, current.active.generation);
    await transition(id, current, candidate, record, from);
    await event(id, current ? 'update' : 'install', 'ready');
    return { version: record.version, buildId: record.buildId };
  });
}

async function change(id, action) {
  return exclusive([id], action, async () => {
    const current = await state(id);
    if (!current) throw rejected('Component is missing');
    if (action === 'stop') {
      await save(id, { ...current, desired: 'stopped' });
      await stop(id);
      retry.delete(id);
    } else {
      if (action === 'restart') await stop(id);
      await save(id, { ...current, desired: 'running' });
      retry.delete(id);
      if (!alive(groups.get(id)?.app)) {
        try { await start(id, current.active); }
        catch (error) {
          const reason = startupReason(error);
          fail(id, reason);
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
  return exclusive([id], 'rollback', async () => {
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
  if (!automaticPolicy || automaticRunning || nextBackupCheck > Date.now() || shuttingDown) return;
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
    if ([...busy.values()].some(action => action !== 'reconcile') || !(await Promise.all(ids.map(state))).some(Boolean)) {
      nextBackupCheck = Date.now() + 5000;
      return;
    }
    await exclusive(ids, 'backup-auto', () => manageBackups(async backups => {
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

async function restore(id, backupId, portable = false) {
  if (!safeId(backupId)) throw rejected('Invalid backup ID');
  if (id !== 'all') validate(id);
  return exclusive(id === 'all' ? ids : [id], 'restore', () => manageBackups(backups => restoreBackup(id, backupId, portable, backups)));
}

async function restoreBackup(id, backupId, portable, backups) {
  const directory = join(backupRoot, backupId);
  const record = await verify(directory, 'backup.json', entry =>
    entry.id === backupId && entry.format === (portable ? 2 : 1) && Array.isArray(entry.apps))
    .catch(() => { throw rejected('Backup integrity verification failed'); });
  const targets = id === 'all' ? record.apps.map(item => item.id) : [id];
  for (const name of targets) validate(name);
  if (!targets.length || new Set(targets).size !== targets.length) throw rejected('Invalid backup component list');
  if (portable) await verifyRelease(join(directory, 'platform'), 'platform');
  {
    const plan = [];
    for (const name of targets) {
      const snapshot = record.apps.find(app => app.id === name);
      const current = await state(name);
      if (!snapshot || (!current && !portable) || !safeId(snapshot.buildId)) throw rejected('Backup or installed component is missing');
      const account = backupAccount();
      const dropSession = name === 'dreame' && await exists(join(directory, name, 'session.dpapi')) &&
        (!account.sid || account.sid !== record.account?.sid || account.computer !== record.account?.computer);
      if (dropSession && !portable) {
        throw rejected('Dreame account backup requires the original Windows account and computer');
      }
      const packageDir = portable ? join(directory, 'releases', name) : codeDir(name, snapshot.buildId);
      const verified = await verifyRelease(packageDir, name);
      if (verified.buildId !== snapshot.buildId) throw rejected('Release ID differs from the backup manifest');
      requireDataSchema(registry.apps[name], verified, snapshot);
      plan.push({ name, current, verified, packageDir, dropSession, candidate: { buildId: verified.buildId, generation: idValue() } });
    }
    const installed = plan.filter(item => item.current).map(item => item.name);
    const point = installed.length ? await backups.create(registry, installed) : null;
    if (portable) {
      for (const item of plan) await copyRelease(item.name, item.packageDir);
    }
    await beginRestore(plan.map(({ name, current, candidate }) => ({ id: name, before: current, candidate })));
    try {
      for (const { name, current, verified, dropSession, candidate } of plan) {
        await transition(name, current, candidate, verified, join(directory, name), {
          desired: 'stopped',
          prepare: dropSession ? target => fs.rm(join(target, 'session.dpapi'), { force: true }) : undefined,
        });
      }
      await finishRestore();
    } catch (error) {
      await recoverRestore(ids, stop, async (name, before) => {
        if (before?.desired === 'running') await start(name, before.active).catch(() => fail(name, 'rollbackRestartFailed'));
      });
      throw error;
    }
    await Promise.all(targets.map(name => event(name, 'restore', 'ready').catch(() => {})));
    return { restored: targets, safetyBackupId: point?.id ?? null,
      reauthenticate: plan.filter(item => item.dropSession).map(item => item.name) };
  }
}

async function migrate(id, sourcePackage, sourceDirectory, engineConfig) {
  return exclusive([id], 'migrate', async () => {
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
  return exclusive(['dreame'], 'shortcuts', async () => {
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
      if (!maintenance || shuttingDown) throw rejected('Maintenance operations are unavailable');
      if (!webAllowed(id, value) || (!ids.includes(value) && value !== 'all') ||
          (id === 'restore' ? !safeId(third) : third !== undefined)) throw rejected('Invalid maintenance operation');
      return maintenance.enqueue(id, args.slice(1));
    case 'backups': return listBackups();
    case 'dreame-shortcuts': return dreameShortcuts(id);
    case 'shutdown':
      if (maintenance?.pending() || [...busy.values()].some(value => value !== 'reconcile')) throw rejected('Component is busy');
      shuttingDown = true;
      lan.shutdown();
      while (busy.size) await delay(100);
      await Promise.allSettled(ids.map(stop));
      setTimeout(() => process.exit(0), 120);
      return { supervisor: false };
    case 'backup':
    case 'backup-portable':
      if (id !== 'all') validate(id);
      {
        const targets = id === 'all' ? ids : [id];
        return exclusive(targets, 'backup', () => manageBackups(backups => backups.create(registry, targets, command === 'backup-portable')));
      }
    case 'restore': return restore(id, value);
    case 'restore-portable': return restore(id, value, true);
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

await init();
for (const id of await recoverRestore(ids)) await event(id, 'recovery', 'restoreReverted').catch(() => {});
try {
  automaticPolicy = backupPolicy(await optional(join(data, 'backup-policy.json'), null));
  if (automaticPolicy) backupScheduler = { status: 'waiting' };
} catch {
  backupScheduler = { status: 'invalidPolicy' };
  await event('system', 'backup-auto', 'invalidPolicy').catch(() => {});
}
maintenance = await operations(stateDir, (action, args) => dispatch(action, args, 'web'), reportFailure).catch(async () => {
  await event('system', 'operations', 'journalUnavailable').catch(() => {});
  return null;
});
for (const id of ids) {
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
while (!shuttingDown) {
  void lan.tick();
  if (!await platformIsTrial()) void scheduleBackup();
  await supervisorTick().catch(() => {});
  await delay(2500);
}

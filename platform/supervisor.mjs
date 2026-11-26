import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeDir, data, exists, generation, local, pipe, registry as loadRegistry, safeId } from './paths.mjs';
import { release as verifyRelease, seal, verify } from './integrity.mjs';
import { alive, assertFree, health, isolatedRegistry, listeners, startGroup, stopGroup, waitHealthy } from './processes.mjs';
import { legacySource, snapshotData } from './data.mjs';
import { rpcServer } from './rpc.mjs';
import { event, events, init, metadata, save, state, token } from './state.mjs';

const registry = await loadRegistry();
const ids = Object.keys(registry.apps);
const webToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
const groups = new Map();
const busy = new Map();
const retry = new Map();
const checked = new Map();
const backups = join(data, 'backups');
const idValue = () => crypto.randomUUID().replaceAll('-', '');
let shuttingDown = false;

function rejected(message) {
  return Object.assign(new Error(message), { expose: true });
}
function validate(id) {
  if (!ids.includes(id)) throw rejected('Unknown component');
}
function fail(id, reason) {
  const failures = (retry.get(id)?.failures || 0) + 1;
  retry.set(id, { failures, next: Date.now() + Math.min(60000, 1000 * (2 ** failures)), reason });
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
  const occupant = rows.find(row => row.protocol === 'TCP' && row.port === port);
  const processId = alive(group?.app) ? group.app.pid : null;
  const active = current && await metadata(codeDir(id, current.active.buildId)).catch(() => null);
  const previous = current?.previous && await metadata(codeDir(id, current.previous.buildId)).catch(() => null);
  let status = 'missing';
  let reason = null;
  if (invalid) { status = 'invalid'; reason = 'stateCheckFailed'; }
  else if (busy.has(id) && busy.get(id) !== 'reconcile') status = 'maintenance';
  else if (occupant && occupant.pid !== processId) status = 'conflict';
  else if (current?.desired === 'stopped') status = 'stopped';
  else if (alive(group?.app)) status = check?.ready ? 'ready' : 'degraded';
  else if (retry.has(id)) status = 'retrying';
  else if (current) status = 'starting';
  if (status === 'conflict') reason = 'portConflict';
  else if (status === 'retrying') reason = retry.get(id).reason;
  else if (status === 'degraded') reason = check?.reason || 'waitingForHealth';
  return {
    id, label: spec.label, url: local(port) + spec.page, port, status, reason,
    desired: current?.desired || null, processId, active, previous: previous || null,
    checkedAt: check?.time || null, startedAt: group?.startedAt || null,
    ...(id === 'camera' && { dependency: { id: 'go2rtc', port: registry.ports.go2rtc,
      version: registry.go2rtc.version, processId: alive(group?.engine) ? group.engine.pid : null,
      ready: check?.engine === true && !!alive(group?.engine) } }),
  };
}

async function status() {
  const rows = await listeners();
  return { apiVersion: 1, apps: await Promise.all(ids.map(id => describe(id, rows))) };
}
async function stop(id) {
  const group = groups.get(id);
  await stopGroup(id, group);
  groups.delete(id);
  checked.delete(id);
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
      checked.set(id, { ready: true, time: new Date().toISOString(), engine: id === 'camera' });
      retry.delete(id);
    }
  } catch (error) {
    if (!options.probe) await stop(id);
    throw error;
  } finally {
    if (options.probe) await stopGroup(id, group);
  }
}

async function supervisorTick() {
  const rows = await listeners();
  for (const id of ids) {
    if (busy.has(id) || shuttingDown) continue;
    void exclusive([id], 'reconcile', async () => {
      const current = await state(id);
      if (!current || current.desired !== 'running') return;
      const group = groups.get(id);
      if (alive(group?.app) && (id !== 'camera' || alive(group.engine))) {
        const result = await health(id, registry, group, rows).catch(() => ({ ready: false, reason: 'healthUnavailable' }));
        checked.set(id, { ...result, time: new Date().toISOString() });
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
        const reason = error.message === 'Port conflict' ? 'portConflict' : 'startupFailed';
        fail(id, reason);
        await event(id, 'watchdog', reason);
      }
    }).catch(() => event(id, 'watchdog', 'stateCheckFailed').catch(() => {}));
  }
}

async function copyRelease(id, source) {
  const record = await verifyRelease(source, id).catch(() => { throw rejected('Package integrity verification failed'); });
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
  if (installed.buildId !== record.buildId || JSON.stringify(installed.files) !== JSON.stringify(record.files)) {
    throw rejected('Build ID already belongs to a different package');
  }
  return installed;
}

async function transition(id, old, candidate, verified, snapshot, prepare, previous = old?.active || null) {
  // The active pointer remains committed to the old build until the candidate has passed health validation.
  await stop(id);
  let started = false;
  try {
    const target = generation(id, candidate.generation);
    await fs.mkdir(target, { recursive: true });
    if (snapshot) await snapshotData(id, registry.apps[id], snapshot, target);
    if (prepare) await prepare(target);
    const desired = old?.desired || 'running';
    if (desired === 'running') {
      await start(id, candidate, verified);
      started = true;
    }
    await save(id, { active: candidate, previous, desired });
    retry.delete(id);
  } catch {
    if (started) await stop(id);
    if (old?.desired === 'running') {
      try { await start(id, old.active); }
      catch {
        fail(id, 'rollbackRestartFailed');
        await event(id, 'rollback', 'restartPending');
        throw rejected('Activation failed. Previous version remains selected and restart is pending.');
      }
    }
    await event(id, 'activate', old ? 'rolledBack' : 'failed');
    throw rejected(old ? 'Activation failed. The previous build and data were restored.' : 'Activation failed before the first release was selected.');
  }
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
    const candidate = { buildId: record.buildId, generation: idValue() };
    const smoke = { ...candidate, generation: idValue() };
    try { await start(id, smoke, record, await isolatedRegistry(registry, id), { probe: true }); }
    catch (error) {
      await event(id, 'preflight', 'failed');
      throw rejected('The new build failed isolated startup: ' + (error.message.match(/^\w+$/)?.[0] || 'startupFailed'));
    } finally { await fs.rm(generation(id, smoke.generation), { recursive: true, force: true }); }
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
      if (!alive(groups.get(id)?.app)) {
        try { await start(id, current.active); }
        catch (error) {
          fail(id, 'startupFailed');
          await event(id, action, 'startupFailed');
          throw rejected(error.message === 'Port conflict' ? 'Port conflict' : 'Startup failed. Retry scheduled.');
        }
      }
    }
    await event(id, action, 'completed');
    return { desired: action === 'stop' ? 'stopped' : 'running' };
  });
}

async function rollback(id) {
  return exclusive([id], 'rollback', async () => {
    const current = await state(id);
    if (!current?.previous) throw rejected('No previous release is available');
    const record = await verifyRelease(codeDir(id, current.previous.buildId), id);
    const candidate = { buildId: current.previous.buildId, generation: idValue() };
    await transition(id, current, candidate, record, generation(id, current.previous.generation));
    await event(id, 'rollback', 'ready');
    return { version: record.version, buildId: record.buildId };
  });
}

const account = () => ({ sid: process.env.HOMEHUB_WINDOWS_SID, computer: process.env.COMPUTERNAME });
async function listBackups() {
  if (!await exists(backups)) return [];
  const dirs = await fs.readdir(backups);
  const found = [];
  for (const name of dirs.filter(safeId)) {
    const manifest = await fs.readFile(join(backups, name, 'backup.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (manifest?.id === name) found.push({ id: name, createdAt: manifest.createdAt, apps: manifest.apps.map(item => item.id) });
  }
  return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}
async function createBackup(targets) {
  return exclusive(targets, 'backup', async () => {
    const id = idValue();
    const stage = join(backups, '.backup-' + id);
    await fs.mkdir(stage, { recursive: true });
    const apps = [];
    try {
      for (const app of targets) {
        const current = await state(app);
        if (!current) continue;
        await snapshotData(app, registry.apps[app], generation(app, current.active.generation), join(stage, app));
        apps.push({ id: app, ...await metadata(codeDir(app, current.active.buildId)), desired: current.desired });
      }
      if (!apps.length) throw rejected('No installed components to back up');
      const config = join(data, 'homehub.json');
      if (await exists(config)) await fs.copyFile(config, join(stage, 'homehub.json'));
      const createdAt = new Date().toISOString();
      await seal(stage, { id, createdAt, account: account(), apps, format: 1 }, 'backup.json');
      await fs.rename(stage, join(backups, id));
      await event('system', 'backup', 'completed');
      return { id, createdAt, apps: apps.map(item => item.id) };
    } finally { await fs.rm(stage, { recursive: true, force: true }); }
  });
}

async function restore(id, backupId) {
  if (!safeId(backupId)) throw rejected('Invalid backup ID');
  const directory = join(backups, backupId);
  const record = await verify(directory, 'backup.json', entry => entry.id === backupId && entry.format === 1 && Array.isArray(entry.apps))
    .catch(() => { throw rejected('Backup integrity verification failed'); });
  const targets = id === 'all' ? record.apps.map(item => item.id) : [id];
  const restored = [];
  for (const name of targets) validate(name);
  if (!targets.length || new Set(targets).size !== targets.length) throw rejected('Invalid backup component list');
  return exclusive(targets, 'restore', async () => {
    const plan = [];
    for (const name of targets) {
      const snapshot = record.apps.find(app => app.id === name);
      const current = await state(name);
      if (!snapshot || !current || !safeId(snapshot.buildId)) throw rejected('Backup or installed component is missing');
      if (name === 'dreame' && await exists(join(directory, name, 'session.dpapi')) &&
          (!account().sid || account().sid !== record.account?.sid || account().computer !== record.account?.computer)) {
        throw rejected('Dreame account backup requires the original Windows account and computer');
      }
      const verified = await verifyRelease(codeDir(name, snapshot.buildId), name);
      plan.push({ name, current, verified, buildId: snapshot.buildId });
    }
    for (const item of plan) {
      const { name, current, verified, buildId } = item;
      try {
        await transition(name, current, { buildId, generation: idValue() }, verified, join(directory, name));
        await event(name, 'restore', 'ready');
        restored.push(name);
      } catch (error) {
        if (!restored.length) throw error;
        throw rejected('Restore stopped at ' + name + '. Completed components: ' + restored.join(', '));
      }
    }
    return { restored };
  });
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
    await transition(id, null, { buildId: verified.buildId, generation: idValue() }, verified, source,
      id === 'camera' ? target => fs.copyFile(resolve(engineConfig), join(target, 'go2rtc.yaml')) : null);
    await event(id, 'migrate', 'ready');
    return { id, version: verified.version };
  });
}

async function dispatch(command, args, mode) {
  const [id, value, third, fourth] = args;
  if (mode === 'web' && (!['status', 'events', 'backups', 'start', 'stop', 'restart', 'backup', 'rollback', 'restore'].includes(command) ||
      (id === 'hub' && command !== 'backup') || (id === 'all' && command === 'restore'))) throw rejected('Forbidden');
  switch (command) {
    case 'ping': return { supervisor: true };
    case 'status': return status();
    case 'events': return events();
    case 'backups': return listBackups();
    case 'shutdown':
      if ([...busy.values()].some(value => value !== 'reconcile')) throw rejected('Component is busy');
      shuttingDown = true;
      while (busy.size) await delay(100);
      await Promise.allSettled(ids.map(stop));
      setTimeout(() => process.exit(0), 120);
      return { supervisor: false };
    case 'backup':
      if (id !== 'all') validate(id);
      return createBackup(id === 'all' ? ids : [id]);
    case 'restore': return restore(id, value);
    default: validate(id);
  }
  switch (command) {
    case 'install':
    case 'update': return update(id, resolve(value), command === 'update');
    case 'start':
    case 'stop':
    case 'restart': return change(id, command);
    case 'rollback': return rollback(id);
    case 'migrate': return migrate(id, resolve(value), third, fourth);
    default: throw rejected('Unknown operation');
  }
}

await init();
const server = rpcServer(await token(), webToken, dispatch);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(pipe, resolve);
});
while (!shuttingDown) {
  await supervisorTick().catch(() => {});
  await delay(2500);
}

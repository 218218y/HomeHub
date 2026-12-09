import { transferComponents } from './transfer-data.mjs';
import { promises as fs } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeDir, data, exists, generation, install, local, optional, pipe, read, registry as loadRegistry, runtime, safeId, stateDir, write } from './paths.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { alive, assertFree, closePortReader, enablePortReader, health, listeners, recoverCameraEngine, startGroup, stopGroup, verifyStable, waitHealthy } from './processes.mts';
import { rpcServer } from './rpc.mts';
import { allowedWebCommand, maintenanceRequest } from './supervisor-policy.mts';
import { gatewayAccess, gatewaySettings, gatewayTls } from './gateway-access.mjs';
import { listenGateway } from './gateway.mts';
import { gatewayHost } from './gateway-host.mjs';
import { lanPage } from './gateway-policy.mts';
import { operations } from './operations.mts';
import { automaticBackups, backupPolicy, freeMiB } from './backup-policy.mjs';
import { backupRoot, listBackups, manageBackups, recoveryCopies } from './backup-store.mts';
import { requireDataSchema, requireGeneration } from './data-schema.mts';
import { createLifecycle, startupReason } from './lifecycle.mts';
import { dreameShortcuts } from './dreame-maintenance.mjs';
import { recoverDirectory } from './directory-replacement.mjs';
import { recoverRestore, restoreRecord } from './restore-journal.mjs';
import { restoreBackup } from './restore-service.mts';
import { processEvents } from './diagnostics.mjs';
import { fault, faults, publicFault, recordFault } from './faults.mjs';
import { HealthMonitor, portOwnership, recoveryDecision } from './health-monitor.mts';
import { sameVersion } from './component-state.mts';
import { OperationCoordinator, rejected } from './operation-coordinator.mts';
import { LightingPreparation } from './lighting-preparation.mts';
import { RestoreCoordinator } from './restore-coordinator.mts';
import { TransactionManager } from './transaction-manager.mts';
import { event, eventJournal, events } from './events.mjs';
import { beginTransaction, endTransaction, init, metadata, readTransaction, state, token } from './state.mts';
import { ShadowAgent, shadowConfiguration } from './cluster/agent.mts';
import { inspectLightingPower, observationAddress, observeDevice } from './cluster/device-observation.mts';
import { isUuid } from './cluster/control-plane.mts';
import { LightingPilot } from './cluster/lighting-pilot.mts';
import { previewWindow, schedulePreview } from './cluster/schedule-preview.mts';

const registry = await loadRegistry();
enablePortReader();
const ids = Object.keys(registry.apps);
const agent = new ShadowAgent(stateDir, install);
const lightingPilot = new LightingPilot(join(stateDir, 'cluster-lighting-pilot.json'), agent, lightingPilotRuntime);
const platformBuildId = basename(runtime);
let trial = process.env.HOMEHUB_PLATFORM_TRIAL === platformBuildId;
const trialChecks = new Map();
const webToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
const groups = new Map();
const healthState = new HealthMonitor();
const lightingPreparationJournal = join(stateDir, 'lighting.dev-preparation.json');
const lightingPreparation = new LightingPreparation({
  async read() {
    const stat = await fs.lstat(lightingPreparationJournal).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error('Invalid Lighting preparation journal.');
    const record = await read(lightingPreparationJournal);
    if (record === null) throw new Error('Invalid Lighting preparation journal.');
    return record;
  },
  write: record => write(lightingPreparationJournal, record),
  remove: () => fs.unlink(lightingPreparationJournal),
  active: () => state('lighting'),
  async drain() {
    if ((await stop('lighting'))?.forced) throw rejected('Lighting did not confirm graceful shutdown.');
  },
  async assertFree() {
    if (groups.has('lighting')) throw rejected('The Lighting process has not drained.');
    try { await assertFree('lighting', registry.ports); }
    catch { throw rejected('The installed Lighting listener is busy or ownership is unavailable.'); }
  },
});
const transactions = new TransactionManager({ read: readTransaction, write: beginTransaction, remove: endTransaction,
  active: async id => (await state(id))?.active ?? null, report: (id, outcome) => event(id, 'recovery', outcome) });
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
const coordinator = new OperationCoordinator(id => restoreState.holds(id), id => id === 'lighting' && lightingPreparation.held);
function runMaintenance(targets, action, task) {
  return coordinator.run(targets, action, async () => {
    for (const id of targets) {
      if (await transactions.check(id)) throw rejected('Version transaction recovery is required for this component.');
    }
    return task();
  });
}
const lifecycle = createLifecycle({ registry, runMaintenance, start, stop, transactions, healthState,
  isRunning: id => Boolean(alive(groups.get(id)?.app)) });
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
async function inspect(id, rows) {
  let invalid = false;
  const current = await state(id).catch(() => { invalid = true; return null; });
  const group = groups.get(id);
  const processId = alive(group?.app) ? group.app.pid : null;
  const desired = current?.desired ?? null;
  const inMaintenance = coordinator.inMaintenance(id);
  const health = healthState.describe(id, { desired, processId, invalid, inMaintenance: coordinator.blocksRouting(id),
    portOwnership: portOwnership(rows, registry.ports[id], processId),
    pointerMatches: Boolean(current && sameVersion(group?.active, current.active)),
    recoveryReason: restoreState.holds(id) ? 'restoreRecoveryRequired' : transactions.blocksRuntime(id) ? 'versionRecoveryRequired' : null });
  return { current, group, desired, processId, health: { ...health, inMaintenance },
    target: !agent.shadow && health.routable && registry.apps[id].gateway !== false && group?.release.gatewayPath === 1 &&
      !coordinator.closing ? local(registry.ports[id]) : null };
}

async function describe(id, rows) {
  const spec = registry.apps[id];
  const port = registry.ports[id];
  const { current, group, desired, processId, target, health: { engineReady, ...health } } = await inspect(id, rows);
  const active = current && await metadata(codeDir(id, current.active.buildId)).catch(() => null);
  const previous = current?.previous && await metadata(codeDir(id, current.previous.buildId)).catch(() => null);
  return {
    id, label: spec.label, url: local(port) + spec.page, port, ...health, routable: Boolean(target),
    ...(trial && { trialVerification: trialChecks.get(id) ?? 'pending' }),
    desired, processId, active, previous: previous || null, startedAt: group?.startedAt || null,
    ...(id === 'camera' && { dependency: { id: 'go2rtc', port: registry.ports.go2rtc,
      version: group?.engineVersion ?? null, processId: alive(group?.engine) ? group.engine.pid : null,
      ready: Boolean(engineReady && alive(group?.engine)) } }),
  };
}

async function status() {
  const rows = await listeners().catch(() => null);
  return { apiVersion: 1, platformBuildId, supervisorProcessId: process.pid, platformTrial: trial, lan: lan.status(), automaticBackup: backupScheduler,
    cluster: { ...agent.status(), lightingPilot: lightingPilotStatus() },
    restoreRecovery: restoreState.report, restoreResumeFailures: restoreState.resumeFailures, versionRecovery: transactions.report,
    operationJournal: maintenance?.status() ?? 'journalUnavailable', operationClock: 1, eventJournal: eventJournal.report,
    apps: await Promise.all(ids.map(id => describe(id, rows))) };
}

async function support() {
  const system = await status();
  return {
    apiVersion: 1, createdAt: new Date().toISOString(),
    apps: system.apps.map(({ id, status, desired, reason, readiness, liveness, active }) =>
      ({ id, status, desired, reason, readiness, liveness, version: active?.version, buildId: active?.buildId })),
    automaticBackup: { status: backupScheduler.status },
    restoreRecovery: system.restoreRecovery, restoreResumeFailures: system.restoreResumeFailures, versionRecovery: system.versionRecovery,
    operationJournal: system.operationJournal, eventJournal: system.eventJournal,
    cluster: { mode: system.cluster.mode, state: system.cluster.state, lastSync: system.cluster.lastSync },
    lan: { enabled: system.lan.enabled, listening: system.lan.listening, error: system.lan.error },
    processes: await processEvents(),
    faults: (await faults().catch(() => [])).slice(-40),
  };
}

const lan = gatewayHost(async requested => {
  if (agent.shadow) { requested(false); return null; }
  const config = await optional(join(data, 'lan.json'), null);
  requested(config?.enabled === true);
  lanAccess ??= await gatewayAccess(data);
  return gatewaySettings(config, Object.values(registry.ports));
}, settings => gatewayTls(data, settings.hostname, settings.tlsSource), (settings, tls) =>
  listenGateway({ ...settings, homeOrigin: local(registry.ports.hub) }, data, lanAccess, {
    target: async id => (await inspect(id, await listeners().catch(() => null))).target,
    status: async permitted => {
      const rows = await listeners().catch(() => null);
      return Promise.all(permitted.map(async id => {
        const { health, target } = await inspect(id, rows);
        return { id, label: registry.apps[id].label, status: health.status, available: Boolean(target), url: lanPage(id) };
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
  if (result?.forced && group.release.gracefulStop === 1) void event(id, 'shutdown', 'forced');
  return result;
}
async function start(id, active, verified, config = registry, options = {}) {
  if (agent.shadow && id !== 'hub' && !options.probe) throw rejected('Hardware components are disabled in shadow mode.');
  if (id === 'lighting' && lightingPreparation.held) throw rejected('Lighting has an active DEV preparation.');
  if (!options.probe) {
    const selected = await state(id);
    const systemRestore = await restoreRecord(ids);
    if (await platformIsTrial() || selected?.desired !== 'running' || !sameVersion(selected.active, active) ||
        (systemRestore && systemRestore.phase !== 'committed' &&
          systemRestore.entries.some(entry => entry.id === id))) throw new Error('activationNotCommitted');
  } else if (verified?.offlinePreflight !== 1) throw new Error('offlinePreflightRequired');
  const directory = codeDir(id, active.buildId);
  await recoverDirectory(directory, async path => (await verifyRelease(path, id)).buildId === active.buildId);
  const record = verified || await verifyRelease(directory, id);
  if (record.buildId !== active.buildId) throw new Error('Release metadata disagrees with active pointer');
  requireDataSchema(registry.apps[id], record);
  const folder = generation(id, active.generation);
  await requireGeneration(folder, record);
  const group = await startGroup(id, config, record, directory, folder, webToken, options.probe === true);
  if (!options.probe) {
    group.active = active;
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
  const online = [];
  for (const id of ids) {
    if (agent.shadow && id !== 'hub') continue;
    if (coordinator.onlineMaintenance(id)) {
      const group = groups.get(id);
      if (!alive(group?.app)) continue;
      online.push((async () => {
        const owners = await (rows ??= listeners().catch(() => null));
        if (!owners) return;
        const result = await health(id, registry, group, owners);
        if (groups.get(id) !== group || coordinator.blocksRouting(id)) return;
        healthState.record(id, result);
        await heartbeat(id, group);
      })());
      continue;
    }
    if (!coordinator.canReconcile(id)) continue;
    void coordinator.run([id], 'reconcile', async () => {
      await transactions.check(id);
      if (transactions.blocksRuntime(id)) {
        await stop(id);
        return;
      }
      const current = await state(id);
      const group = groups.get(id);
      if (group && (current?.desired !== 'running' || !sameVersion(group.active, current.active))) {
        await stop(id);
        return;
      }
      if (current?.desired !== 'running') return;
      if (alive(group?.app)) {
        const owners = await (rows ??= listeners().catch(() => null));
        if (!owners) {
          healthState.record(id, { live: null, ready: null, reason: 'networkOwnershipUnavailable' });
          return;
        }
        const result = await health(id, registry, group, owners);
        healthState.record(id, result);
        if (id === 'camera') {
          await recoverCameraEngine(registry, group, owners, result).catch(() => event(id, 'watchdog', 'engineRestartFailed'));
        }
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
  await Promise.allSettled(online);
}

function verifyPlatformTrial() {
  for (const id of ids) {
    if (trialChecks.has(id)) continue;
    trialChecks.set(id, 'checking');
    void coordinator.run([id], 'reconcile', async () => {
      const current = await state(id);
      if (current?.desired === 'running') await lifecycle.verifyTrial(id, current.active);
      trialChecks.set(id, 'verified');
    }).catch(() => trialChecks.set(id, 'failed'));
  }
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
    if (coordinator.hasMaintenance || lightingPreparation.held || !(await Promise.all(ids.map(state))).some(Boolean)) {
      nextBackupCheck = Date.now() + 5000;
      return;
    }
    await runMaintenance(ids, 'backup-auto', () => manageBackups(async backups => {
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

async function restore(id, backupId, portable = false, disaster = false, transfer = false) {
  if (!safeId(backupId)) throw rejected('Invalid backup ID');
  if (id !== 'all') validate(id);
  return runMaintenance(id === 'all' ? ids : [id], 'restore', () => manageBackups(backups =>
    restoreBackup(registry, backups, { id, backupId, portable, disaster, transfer }, lifecycle, restoreState)));
}

async function clusterComponent(id, capability, version = 1, expectedBuildId) {
  const active = (await state(id))?.active;
  if (!active) throw rejected('The device component is not installed.');
  if (expectedBuildId && active.buildId !== expectedBuildId) throw rejected('The device component changed during the operation.');
  const folder = codeDir(id, active.buildId);
  const manifest = await verifyRelease(folder, id);
  if (manifest.buildId !== active.buildId || manifest[capability] !== version) {
    throw rejected('Update the device component to support this operation.');
  }
  return join(folder, registry.apps[id].entry);
}

function lightingRecoveryHeld() {
  return restoreState.holds('lighting') || lightingPreparation.held || transactions.blocksRuntime('lighting');
}

function lightingPilotStatus() {
  return lightingPilot.status(trial || lightingRecoveryHeld());
}

async function lightingPilotRuntime() {
  if (await platformIsTrial()) return null;
  await transactions.check('lighting');
  if (lightingRecoveryHeld()) return null;
  const active = (await state('lighting'))?.active;
  if (!active) return null;
  return { buildId: active.buildId, executable: () => clusterComponent('lighting', 'clusterPowerWorker', 4, active.buildId) };
}

async function dispatch(command, args, mode) {
  const [id, value, third, fourth] = args;
  if (mode === 'web' && !allowedWebCommand(command, id)) throw rejected('Forbidden');
  if (await platformIsTrial() && !['ping', 'status', 'support', 'lan-status', 'shutdown'].includes(command)) {
    throw rejected('Platform activation is being verified');
  }
  if (agent.shadow && (['restore','restore-portable','restore-disaster','transfer-apply','migrate','dreame-shortcuts','lan-account','dev-lighting-prepare'].includes(command) ||
      (['install','update','repair','start','restart','rollback'].includes(command) && id !== 'hub'))) {
    throw rejected('The operation is unavailable in shadow mode.');
  }
  switch (command) {
    case 'ping': return { supervisor: true };
    case 'status': return status();
    case 'support': return support();
    case 'cluster-status': return { ...agent.status(), lightingPilot: lightingPilotStatus() };
    case 'cluster-configuration': return { apiVersion: 1, data: agent.configuration() };
    case 'cluster-shadow': {
      if (args.length !== 4) throw rejected('Use cluster-shadow PROJECT_URL HOME_ID PUBLISHABLE_KEY COMPUTER_NAME.');
      let settings;
      try { settings = shadowConfiguration(id, value, third, fourth); }
      catch { throw rejected('Invalid shadow project, home, publishable key or computer name.'); }
      if (agent.shadow) throw rejected('This installation is already in shadow mode.');
      return runMaintenance(ids, 'cluster-shadow', async () => {
        if (maintenance?.pending() || restoreState.report.status !== 'clear' || lightingPreparation.held || await exists(join(install, 'platform.transaction'))) {
          throw rejected('Finish existing HomeHub maintenance before joining in shadow mode.');
        }
        for (const app of ids.filter(component => component !== 'hub')) {
          if ((await state(app))?.desired === 'running' || groups.has(app)) {
            throw rejected('Stop all managed hardware components before enabling shadow mode.');
          }
        }
        const rows = await listeners().catch(() => null);
        const hardwarePorts = Object.entries(registry.ports).filter(([component]) => component !== 'hub').map(([, port]) => port);
        if (!rows || rows.some(row => hardwarePorts.includes(row.port))) {
          throw rejected('Hardware ports are in use or their ownership could not be verified.');
        }
        await agent.configure(settings);
        lan.shutdown();
        return agent.status();
      });
    }
    case 'cluster-pair':
      if (args.length !== 2 || !agent.shadow) throw rejected('Enable shadow mode before signing in a node.');
      try { return await agent.pair(id, value); }
      catch { throw rejected('Pairing failed. Check the assigned node account, project and home, or try again after synchronization.'); }
    case 'cluster-sign-out':
      if (args.length || !agent.shadow) throw rejected('Shadow mode is required.');
      return runMaintenance(['lighting'], command, async () => {
        await agent.signOut();
        return agent.status();
      });
    case 'cluster-lighting-pilot': {
      if (!agent.shadow || !(id === 'disable' && args.length === 1 || id === 'enable' && args.length === 3 && isUuid(value))) {
        throw rejected('Use cluster-lighting-pilot enable CATALOG_DEVICE_ID PRIVATE_IPV4 or cluster-lighting-pilot disable.');
      }
      return runMaintenance(['lighting'], command, async () => {
        if (id === 'disable') await lightingPilot.disable();
        else {
          try { await lightingPilot.enable(value, observationAddress(third)); }
          catch { throw rejected('Lighting pilot readiness failed. Check sync, owner approval, the sealed component and the verified LAN device.'); }
        }
        return lightingPilot.status();
      });
    }
    case 'cluster-observe':
    case 'cluster-power-preflight': {
      const powerPreflight = command === 'cluster-power-preflight';
      if (args.length !== 3 || !(powerPreflight ? ['lighting'] : ['climate','lighting']).includes(id) || !isUuid(value)) {
        throw rejected(powerPreflight ? 'Use cluster-power-preflight lighting CATALOG_DEVICE_ID PRIVATE_IPV4.' :
          'Use cluster-observe climate|lighting CATALOG_DEVICE_ID PRIVATE_IPV4.');
      }
      let address;
      try { address = observationAddress(third); }
      catch { throw rejected('Select a private IPv4 address.'); }
      return runMaintenance([id], command, async () => {
        const binding = agent.shadowDevice(id, value);
        if (!binding) throw rejected('Synchronize an approved shadow installation before observing a catalog device.');
        const pilotRead = powerPreflight ? lightingPilot.inspect(value, address) : null;
        const executable = pilotRead ? null : await clusterComponent(id, powerPreflight ? 'clusterPowerPreflight' : 'clusterObservation');
        const observation = powerPreflight ? { mainPower: await (pilotRead ?? inspectLightingPower(executable, binding.vendorRef, address)) }
          : { capabilities: await observeDevice(executable, binding.vendorRef, address) };
        if (agent.shadowDevice(id, value)?.revision !== binding.revision) throw rejected('The catalog changed during observation.');
        return { deviceId: value, vendorRef: binding.vendorRef, catalogRevision: binding.revision,
          observedAt: new Date().toISOString(), ...observation, writeReady: false };
      });
    }
    case 'cluster-plan': {
      if (![1, 3].includes(args.length) || !['climate','lighting'].includes(id)) {
        throw rejected('Use cluster-plan climate|lighting [AFTER_UTC THROUGH_UTC].');
      }
      let window;
      try { window = previewWindow(value, third); }
      catch (error) { throw rejected(error.message); }
      return runMaintenance([id], 'cluster-plan', async () => {
        const input = agent.planInput(id);
        if (!input) throw rejected('Synchronize an approved shadow installation before previewing schedules.');
        const executable = await clusterComponent(id, 'clusterSchedulePreview');
        let result;
        try { result = await schedulePreview(executable, { ...input, ...window }); }
        catch (error) { throw rejected(error.message); }
        const current = agent.planInput(id);
        if (!current || current.catalog.cursor !== input.catalog.cursor || current.definitions.cursor !== input.definitions.cursor) {
          throw rejected('The shared configuration changed during the preview. Run it again.');
        }
        return result;
      });
    }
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
    case 'dev-lighting-status':
      if (args.length) throw rejected('Use dev-lighting-status without arguments.');
      return lightingPreparation.report;
    case 'dev-lighting-prepare':
    case 'dev-lighting-release': {
      if (id !== 'lighting' || !safeId(value) || args.length !== 2) {
        throw rejected('Use a Lighting component and a valid preparation ID.');
      }
      validate(id);
      return runMaintenance([id], command, async () => {
        if (command === 'dev-lighting-prepare') {
          if (maintenance?.pending() || restoreState.active || await exists(join(install, 'platform.transaction'))) {
            throw rejected('Platform or component maintenance is in progress.');
          }
          const result = await lightingPreparation.prepare(value);
          await event(id, 'dev-lighting-prepare', 'quiesced').catch(() => {});
          return result;
        }
        const result = await lightingPreparation.release(value);
        healthState.clearFailure(id);
        await event(id, 'dev-lighting-release', 'released').catch(() => {});
        return result;
      });
    }
    case 'queue-operation':
    case 'queue-operation-keyed':
    case 'queue-operation-clock': {
      if (!maintenance || coordinator.closing) throw rejected('Maintenance operations are unavailable');
      const request = maintenanceRequest(args, command !== 'queue-operation');
      if (agent.shadow && !['backup','stop'].includes(request.action)) throw rejected('The operation is unavailable in shadow mode.');
      if (request.args[0] !== 'all') validate(request.args[0]);
      if (lightingPreparation.held && ['all', 'lighting'].includes(request.args[0])) {
        throw rejected('Release the Lighting DEV preparation before maintenance.');
      }
      return maintenance.enqueue(request.action, request.args, request.requestId);
    }
    case 'backups': return listBackups();
    case 'recovery-copies': return recoveryCopies();
    case 'restore-recovery':
      if (!args.length && restoreState.report.status !== 'clear') await restoreState.check();
      return restoreState.report;
    case 'dreame-shortcuts': return dreameShortcuts(id, runMaintenance, lifecycle.transition);
    case 'shutdown':
      if (lightingPreparation.held) throw rejected('Release the Lighting DEV preparation before shutting down Platform.');
      if (maintenance?.pending() || restoreState.active) throw rejected('Component is busy');
      coordinator.beginShutdown();
      try {
        await lightingPilot.close();
        await coordinator.waitForIdle();
      }
      catch (error) { coordinator.cancelShutdown(); throw error; }
      lan.shutdown();
      await agent.close();
      await Promise.allSettled(ids.map(stop));
      closePortReader();
      const eventsPending = await eventJournal.drain();
      if (eventsPending) process.stderr.write(`HomeHub shutdown: ${eventsPending} events could not be saved.\n`);
      setTimeout(() => process.exit(0), 120);
      return { supervisor: false, ...(eventsPending && { eventsPending }) };
    case 'backup':
    case 'backup-portable':
      if (id !== 'all') validate(id);
      {
        const targets = id === 'all' ? ids : [id];
        return runMaintenance(targets, 'backup', () => manageBackups(backups => backups.create(registry, targets, command === 'backup-portable')));
      }
    case 'transfer-create': {
      if (args.length !== 1 || (id !== 'all' && !transferComponents.includes(id))) throw rejected('Use transfer-create all or a supported device component.');
      const targets = id === 'all' ? ids.filter(name => transferComponents.includes(name)) : [id];
      return runMaintenance(targets, 'backup', () => manageBackups(backups => backups.create(registry, targets, false, false, true)));
    }
    case 'transfer-apply':
      if (args.length !== 3 || third !== 'replace' || (id !== 'all' && !transferComponents.includes(id))) {
        throw rejected('Use transfer-apply COMPONENT BACKUP_ID replace. This replaces the selected device data and leaves the component stopped.');
      }
      return restore(id, value, false, false, true);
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
    case 'update': return lifecycle.update(id, resolve(value), command === 'update');
    case 'repair': return lifecycle.repair(id, resolve(value));
    case 'start':
    case 'stop':
    case 'restart': return lifecycle.change(id, command);
    case 'rollback': return lifecycle.rollback(id, mode === 'operator' ? value : undefined);
    case 'migrate': return lifecycle.migrate(id, resolve(value), third, fourth);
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
await agent.load();
await lightingPilot.load();
await lightingPreparation.load();
await events();
let restoreInitialized = false;
try {
  automaticPolicy = backupPolicy(await optional(join(data, 'backup-policy.json'), null));
  if (automaticPolicy) backupScheduler = { status: 'waiting' };
} catch {
  backupScheduler = { status: 'invalidPolicy' };
  await event('system', 'backup-auto', 'invalidPolicy').catch(() => {});
}
if (!trial) await checkMaintenanceJournal();
async function initializeRecovery() {
  await restoreState.check(true);
  await Promise.all(ids.filter(id => !restoreState.holds(id)).map(id => transactions.check(id)));
  restoreInitialized = true;
}
if (!trial) await initializeRecovery();
const server = rpcServer(await token(), webToken, dispatch, reportFailure);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(pipe, resolve);
});
const pilotTimer = setInterval(() => {
  if (restoreInitialized && !trial && lightingPilot.configured && coordinator.canReconcile('lighting')) {
    void coordinator.run(['lighting'], 'reconcile', () => lightingPilot.tick()).catch(() => {});
  }
}, 750);
pilotTimer.unref();
while (true) {
  if (!coordinator.closing) {
    void lan.tick();
    void eventJournal.flush();
    if (await platformIsTrial()) {
      if (!coordinator.closing) verifyPlatformTrial();
    } else {
      if (!restoreInitialized) await initializeRecovery();
      if (!coordinator.closing) void agent.tick()?.catch(() => {});
      if (restoreState.report.status === 'clear') void scheduleBackup();
      if (!coordinator.closing) void restoreState.tick();
      await checkMaintenanceJournal();
      await supervisorTick().catch(() => {});
    }
  }
  await delay(2500);
}

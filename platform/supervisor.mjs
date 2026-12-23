// @ts-check
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import {
  codeDir,
  data,
  exists,
  generation,
  install,
  local,
  optional,
  pipe,
  read,
  registry as loadRegistry,
  runtime,
  safeId,
  stateDir,
  write,
} from './paths.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import {
  alive,
  assertFree,
  closePortReader,
  enablePortReader,
  heartbeat,
  listeners,
  onActivity,
  startGroup,
  stopGroup,
  verifyStable,
  waitHealthy,
} from './processes.mts';
import { rpcServer } from './rpc.mts';
import { maintenanceRequest } from './supervisor-policy.mts';
import { argument, createSupervisorDispatcher } from './supervisor-dispatch.mts';
import { backupCommands, lifecycleCommands } from './supervisor-maintenance.mts';
import { SupervisorTurn } from './supervisor-turn.mts';
import { Incidents } from './incidents.mts';
import { clusterCommands } from './cluster/supervisor-commands.mts';
import { gatewayAccess, gatewayTls } from './gateway-access.mjs';
import { listenGateway } from './gateway.mts';
import { gatewayWebUi } from './gateway-web-ui.mjs';
import { gatewayListeners, noGateway, readGatewayConfiguration } from './gateway-listeners.mts';
import { gatewayBinding, gatewayFailure, verifyGatewayInterface } from './gateway-network.mts';
import { lanPage } from './gateway-policy.mts';
import { operations } from './operations.mts';
import { installationCleaner } from './installation-cleaner.mts';
import { LightingPilotHost } from './lighting-pilot-host.mts';
import { requireDataSchema, requireGeneration } from './data-schema.mts';
import { createLifecycle, startupReason } from './lifecycle.mts';
import { dreameShortcuts } from './dreame-maintenance.mjs';
import { chooseOpenTarget, readOpenPin, saveOpenPin } from './open-target.mts';
import { recoverDirectory } from './directory-replacement.mjs';
import { recoverRestore, restoreRecord } from './restore-journal.mjs';
import { processEvents } from './diagnostics.mjs';
import { fault, faultCode, faults, publicFault, recordFault } from './faults.mjs';
import { HealthMonitor, portOwnership } from './health-monitor.mts';
import { ApplicationSync, syncPatience } from './application-sync.mts';
import { AutomaticBackup } from './automatic-backup.mts';
import { ComponentCycle } from './component-cycle.mts';
import { sameVersion } from './component-state.mts';
import { VersionCleanup } from './version-cleanup.mts';
import { OperationCoordinator, rejected } from './operation-coordinator.mts';
import { LightingPreparation } from './lighting-preparation.mts';
import { RestoreCoordinator } from './restore-coordinator.mts';
import { TransactionManager } from './transaction-manager.mts';
import { event, eventJournal, events, onEvent } from './events.mjs';
import { openActivityLog, readActivity } from './activity.mjs';
import { beginTransaction, endTransaction, init, metadata, readTransaction, state, token } from './state.mts';
import { ShadowAgent } from './cluster/agent.mts';
import { DreameReplica, dreameReplicaEndpoint } from './cluster/dreame-replica.mts';
import { DreameCloudPilot } from './cluster/dreame-cloud-pilot.mts';
import { DreameHistoryWorker, dreameRunEndpoint } from './cluster/dreame-history-run.mts';
import { applicationTasks } from './cluster/application-tasks.mts';

import { componentPort, componentSpec } from './runtime-contract.mts';

/** @typedef {import('./runtime-contract.mts').ComponentId} ComponentId */
/** @typedef {import('./runtime-contract.mts').Registry} Registry */
/** @typedef {import('./component-state.mts').VersionPointer} VersionPointer */
/** @typedef {import('./release-contract.mts').ReleaseIdentity} ReleaseIdentity */
/** @typedef {import('./component-cycle.mts').ManagedGroup} ManagedGroup */
/** @typedef {import('./component-cycle.mts').PortRows} PortRows */

const registry = await loadRegistry();
enablePortReader();
const ids = Object.keys(registry.apps);
const agent = new ShadowAgent(stateDir, install);
const dreameReplica = new DreameReplica(join(stateDir, 'dreame-replica'));
const dreamePilot = new DreameCloudPilot(join(stateDir, 'dreame-cloud-pilot.json'));
const dreameHistory = new DreameHistoryWorker(join(stateDir, 'dreame-history-run.json'));
const platformBuildId = basename(runtime);
let trial = process.env.HOMEHUB_PLATFORM_TRIAL === platformBuildId;
/** @type {Map<ComponentId, 'checking' | 'verified' | 'failed'>} */
const trialChecks = new Map();
const webToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
/** @type {Map<ComponentId, ManagedGroup>} */
const groups = new Map();
// Every failure that is contained here and not shown to whoever asked goes through this.
const incidents = new Incidents(
  (id, action, error) => {
    void event(id, action, faultCode(error), 'error');
  },
  (id, action) => {
    void event(id, action, 'recovered');
  },
);
const activityLog = openActivityLog(error => {
  // Through the event journal alone would be circular: the incident itself is another line here.
  if (error === undefined) incidents.succeeded('system', 'activity-log');
  else incidents.failed('system', 'activity-log', error);
});
const source = (/** @type {string} */ id) => (id === 'go2rtc' || ids.includes(id) ? id : 'platform');
onEvent((id, action, code, level) => activityLog.record(source(id), { level, action, code }));
onActivity((id, activity) => activityLog.record(id, activity));
// A reader that Windows restarts may fail for a moment without being a fault.
const readerPatience = 15_000;
const healthState = new HealthMonitor();
const lightingPreparationJournal = join(stateDir, 'lighting.dev-preparation.json');
const lightingPreparation = new LightingPreparation({
  async read() {
    const stat = await fs.lstat(lightingPreparationJournal).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096)
      throw new Error('Invalid Lighting preparation journal.');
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
    try {
      await assertFree('lighting', registry.ports);
    } catch (error) {
      throw rejected('The installed Lighting listener is busy or ownership is unavailable.', error);
    }
  },
});
const transactions = new TransactionManager({
  read: readTransaction,
  write: beginTransaction,
  remove: endTransaction,
  active: async id => (await state(id))?.active ?? null,
  report: (id, outcome) => event(id, 'recovery', outcome),
});
const restoreState = new RestoreCoordinator(ids, {
  load: () => restoreRecord(ids),
  recover: async record => {
    await recoverRestore(record, stop);
  },
  async recovered(id, restart) {
    healthState.clearFailure(id);
    await event(id, 'recovery', 'restoreReverted');
    if (restart) {
      const original = await state(id).catch(() => null); // The next turn reads it again and reports it.
      if (original?.desired === 'running')
        await start(id, original.active).catch(error => {
          healthState.fail(id, 'rollbackRestartFailed');
          return event(id, 'recovery', startupReason(error), 'error');
        });
    }
  },
});
const coordinator = new OperationCoordinator(
  id => restoreState.holds(id),
  id => id === 'lighting' && lightingPreparation.held,
);
function historyContext() {
  // A shortcut or settings reconcile in the background must not disconnect the run coordinator.
  if (trial || agent.shadow || !coordinator.isServing('dreame')) return null;
  const connection = agent.dreameHistoryContext();
  const access = dreameReplica.runAccess();
  const group = groups.get('dreame');
  if (
    !access ||
    !connection ||
    connection.api.origin !== access.scope.origin ||
    connection.api.home !== access.scope.home ||
    !alive(group?.app) ||
    !group.dreameReplicaToken ||
    !group.active
  )
    return null;
  return {
    ...connection,
    access,
    bridge: dreameRunEndpoint(
      componentPort(registry, 'dreame'),
      group.dreameReplicaToken,
      group.active.generation,
      access.localDevice,
      access.scope.floor,
    ),
    // The run ledger is read again at least once a minute even when its cloud head has not moved.
    quiet: () => agent.gate.current('dreame-run', 60_000),
    readLedger: (/** @type {() => Promise<any>} */ task) => agent.gate.read('dreame-run', task),
  };
}
// Actions after which an installed version may no longer be selected.
const versionActions = new Set(['update', 'rollback', 'migrate', 'repair', 'restore']);
/**
 * @template T
 * @param {readonly ComponentId[]} targets
 * @param {string} action
 * @param {() => T | Promise<T>} task
 */
function runMaintenance(targets, action, task) {
  return coordinator
    .run(targets, action, async () => {
      for (const id of targets) {
        if (await transactions.check(id))
          throw rejected('Version transaction recovery is required for this component.');
      }
      return task();
    })
    .finally(() => {
      if (versionActions.has(action)) versionCleanup.request();
    });
}
const lightingPilot = new LightingPilotHost(join(stateDir, 'cluster-lighting-pilot.json'), {
  agent,
  coordinator,
  incidents,
  trial: () => trial,
  checkTrial: platformIsTrial,
  checkTransaction: () => transactions.check('lighting'),
  held: lightingRecoveryHeld,
  state: () => state('lighting'),
  executable: buildId => clusterComponent('lighting', 'clusterPowerWorker', 4, buildId),
});
const lifecycle = createLifecycle({
  registry,
  runMaintenance,
  start,
  stop,
  transactions,
  healthState,
  isRunning: id => Boolean(alive(groups.get(id)?.app)),
});
/** @type {Awaited<ReturnType<typeof gatewayAccess>> | undefined} */
let lanAccess;
/** @type {Awaited<ReturnType<typeof operations>> | undefined} */
let maintenance;
let nextJournalRead = 0;
const automaticBackup = new AutomaticBackup({
  registry,
  components: ids,
  incidents,
  busy: () => coordinator.hasMaintenance || lightingPreparation.held,
  installed: async () => (await Promise.all(ids.map(state))).some(Boolean),
  maintain: task => runMaintenance(ids, 'backup-auto', task),
});
/**
 * @param {unknown} error
 * @param {string} action
 * @param {string | undefined} [component]
 * @param {string} [id]
 */
async function reportFailure(error, action, component, id) {
  const record = fault(error, action, component, id);
  /** @type {import('./rpc.mts').Failure} */
  const result = publicFault(error, record);
  try {
    await recordFault(record);
  } catch {
    await event('system', 'diagnostics', 'faultJournalUnavailable', 'error');
    result.error =
      (error instanceof Error && 'expose' in error && error.expose === true
        ? error.message + ' '
        : 'Operation failed. ') + 'The diagnostics journal is unavailable.';
    result.errorCode = 'diagnosticsUnavailable';
    delete result.errorId;
  }
  return result;
}
/** @param {ComponentId} id */
function validate(id) {
  if (!ids.includes(id)) throw rejected('Unknown component');
}
/** Null means that the ownership of the ports is unknown. */
async function portRows() {
  try {
    const rows = await listeners();
    incidents.succeeded('system', 'port-reader');
    return rows;
  } catch (error) {
    if (!coordinator.closing) incidents.failed('system', 'port-reader', error, readerPatience);
    return null;
  }
}
/** @param {ComponentId} id @param {PortRows} rows */
async function inspect(id, rows) {
  let invalid = false; // Shown as stateCheckFailed.
  const current = await state(id).catch(() => {
    invalid = true;
    return null;
  });
  const group = groups.get(id);
  const processId = group && alive(group.app) ? (group.app.pid ?? null) : null;
  const desired = current?.desired ?? null;
  const inMaintenance = coordinator.inMaintenance(id);
  const health = healthState.describe(id, {
    desired,
    processId,
    invalid,
    inMaintenance: coordinator.blocksRouting(id),
    portOwnership: portOwnership(rows, componentPort(registry, id), processId),
    pointerMatches: Boolean(current && sameVersion(group?.active, current.active)),
    recoveryReason: restoreState.holds(id)
      ? 'restoreRecoveryRequired'
      : transactions.blocksRuntime(id)
        ? 'versionRecoveryRequired'
        : null,
  });
  return {
    current,
    group,
    desired,
    processId,
    health: { ...health, inMaintenance },
    target:
      !agent.shadow &&
      health.routable &&
      componentSpec(registry, id).gateway !== false &&
      group?.release.gatewayPath === 1 &&
      !coordinator.closing
        ? local(componentPort(registry, id))
        : null,
  };
}

/** @param {ComponentId} id @param {PortRows} rows */
async function describe(id, rows) {
  const spec = componentSpec(registry, id);
  const port = componentPort(registry, id);
  const {
    current,
    group,
    desired,
    processId,
    target,
    health: { engineReady, ...health },
  } = await inspect(id, rows);
  // Labels only. An installed version that cannot be read is reported when it is started.
  const active = current && (await metadata(codeDir(id, current.active.buildId)).catch(() => null));
  const previous = current?.previous && (await metadata(codeDir(id, current.previous.buildId)).catch(() => null));
  return {
    id,
    label: spec.label,
    url: local(port) + spec.page,
    port,
    ...health,
    routable: Boolean(target),
    ...(trial && { trialVerification: trialChecks.get(id) ?? 'pending' }),
    desired,
    processId,
    active,
    previous: previous || null,
    startedAt: group?.startedAt || null,
    ...(id === 'camera' && {
      dependency: {
        id: 'go2rtc',
        port: registry.ports.go2rtc,
        version: group?.engineVersion ?? null,
        processId: alive(group?.engine) ? group.engine.pid : null,
        ready: Boolean(engineReady && alive(group?.engine)),
      },
    }),
  };
}

async function status() {
  const rows = await portRows();
  return {
    apiVersion: 1,
    platformBuildId,
    supervisorProcessId: process.pid,
    platformTrial: trial,
    lan: lan.status(),
    automaticBackup: automaticBackup.status,
    cluster: { ...agent.status(), lightingPilot: lightingPilot.status() },
    restoreRecovery: restoreState.report,
    restoreResumeFailures: restoreState.resumeFailures,
    versionRecovery: transactions.report,
    operationJournal: maintenance?.status() ?? 'journalUnavailable',
    operationClock: 1,
    eventJournal: eventJournal.report,
    apps: await Promise.all(ids.map(id => describe(id, rows))),
  };
}

async function support() {
  const system = await status();
  return {
    apiVersion: 1,
    createdAt: new Date().toISOString(),
    apps: system.apps.map(({ id, status, desired, reason, readiness, liveness, active }) => ({
      id,
      status,
      desired,
      reason,
      readiness,
      liveness,
      version: active?.version,
      buildId: active?.buildId,
    })),
    automaticBackup: { status: automaticBackup.status.status },
    restoreRecovery: system.restoreRecovery,
    restoreResumeFailures: system.restoreResumeFailures,
    versionRecovery: system.versionRecovery,
    operationJournal: system.operationJournal,
    eventJournal: system.eventJournal,
    cluster: { mode: system.cluster.mode, state: system.cluster.state, lastSync: system.cluster.lastSync },
    lan: {
      enabled: system.lan.enabled,
      listening: system.lan.listening,
      error: system.lan.error,
      configError: system.lan.configError,
      listeners: system.lan.listeners.map(({ id, scope, listening, error, reason }) => ({
        id,
        scope,
        listening,
        error,
        reason,
      })),
    },
    processes: await processEvents(),
    // An unreadable journal is reported as faultJournalUnavailable by the next failure.
    faults: (await faults().catch(() => [])).slice(-40),
    activity: await readActivity().catch(() => []), // Unavailable is reported when a line is written.
  };
}

const openPinFile = join(stateDir, 'open-target.json');
/** What the desktop shortcut opens now (see open-target.mts), with the Hub state that CLI open-target waits for. */
async function openTarget() {
  const [hub, pin, gateways] = await Promise.all([
    portRows().then(rows => describe('hub', rows)),
    readOpenPin(openPinFile),
    // The listeners read the same files and report what is wrong with them.
    agent.shadow ? noGateway : readGatewayConfiguration(data, Object.values(registry.ports)).catch(() => noGateway),
  ]);
  return { hub: hub.status, ...chooseOpenTarget(pin, hub.url, gateways) };
}

const webUi = gatewayWebUi(data);
// Every HTTPS listener of gateways.json (or the legacy lan.json) shares the accounts and
// the engines; each has its own certificate, retries and sessions, so a Tailscale adapter
// that goes away stops only the listener bound to it.
const lan = gatewayListeners({
  async load() {
    if (agent.shadow) return noGateway;
    // Accounts first: lan-account must work while a listener file is being repaired.
    try {
      lanAccess ??= await gatewayAccess(data);
    } catch {
      throw gatewayFailure('LAN account storage is unavailable', 'accountsUnavailable');
    }
    return readGatewayConfiguration(data, Object.values(registry.ports));
  },
  verify: settings => verifyGatewayInterface(settings),
  loadTls: settings => gatewayTls(data, settings.hostname, settings.tlsSource),
  listen(settings, tls) {
    if (!lanAccess) throw new Error('LAN account storage is unavailable');
    return listenGateway(
      { ...settings, homeOrigin: local(componentPort(registry, 'hub')) },
      data,
      lanAccess,
      {
        webUi,
        activity: activity => activityLog.record('gateway', activity),
        target: async id => (await inspect(id, await portRows())).target,
        status: async permitted => {
          const rows = await portRows();
          return Promise.all(
            permitted.map(async id => {
              const { health, target } = await inspect(id, rows);
              return {
                id,
                label: componentSpec(registry, id).label,
                status: health.status,
                available: Boolean(target),
                url: lanPage(id),
              };
            }),
          );
        },
      },
      tls,
    );
  },
  revoke: settings => lanAccess?.shutdown(gatewayBinding(settings)),
  restrict: settings => lanAccess?.restrict(gatewayBinding(settings), peer => settings.accepts(peer)),
  report: (id, outcome) => {
    void event('system', 'lan:' + id, outcome);
  },
});

/** The running engine whose shortcuts the replica edits. @param {string} device @param {string} floor @param {import('./cluster/dreame-sync.mts').DreameCollection} collection */
function dreameShortcutEngine(device, floor, collection) {
  const group = groups.get('dreame');
  if (!alive(group?.app) || !group.dreameReplicaToken || !group.active) return null;
  const { dreameReplicaToken: token, active } = group;
  return dreameReplicaEndpoint(componentPort(registry, 'dreame'), token, active.generation, device, floor, collection);
}

async function platformIsTrial() {
  if (!trial) return false;
  try {
    trial = (await fs.readFile(join(install, 'platform.active'), 'utf8')).trim() !== platformBuildId;
    incidents.succeeded('system', 'platform-selection');
  } catch (error) {
    // A first installation has no selection yet. Without a readable one this remains a trial.
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      incidents.failed('system', 'platform-selection', error);
  }
  return trial;
}
/** @param {ComponentId} id */
async function stop(id) {
  const group = groups.get(id);
  const result = await stopGroup(id, group);
  groups.delete(id);
  healthState.forget(id);
  if (result?.forced && group?.release.gracefulStop === 1) void event(id, 'shutdown', 'forced');
  return result;
}
/**
 * @param {ComponentId} id
 * @param {VersionPointer} active
 * @param {ReleaseIdentity} [verified]
 * @param {Registry} [config]
 * @param {{ probe?: boolean, stable?: boolean }} [options]
 */
async function start(id, active, verified, config = registry, options = {}) {
  if (agent.shadow && id !== 'hub' && !options.probe)
    throw rejected('Hardware components are disabled in shadow mode.');
  if (id === 'lighting' && lightingPreparation.held) throw rejected('Lighting has an active DEV preparation.');
  if (!options.probe) {
    const selected = await state(id);
    const systemRestore = await restoreRecord(ids);
    if (
      (await platformIsTrial()) ||
      selected?.desired !== 'running' ||
      !sameVersion(selected.active, active) ||
      (systemRestore &&
        !(systemRestore.format === 2 && systemRestore.phase === 'committed') &&
        systemRestore.entries.some(entry => entry.id === id))
    )
      throw new Error('activationNotCommitted');
  } else if (verified?.offlinePreflight !== 1) throw new Error('offlinePreflightRequired');
  const directory = codeDir(id, active.buildId);
  await recoverDirectory(directory, async path => (await verifyRelease(path, id)).buildId === active.buildId);
  const record = verified || (await verifyRelease(directory, id));
  if (record.buildId !== active.buildId) throw new Error('Release metadata disagrees with active pointer');
  requireDataSchema(componentSpec(registry, id), record);
  const folder = generation(id, active.generation);
  await requireGeneration(folder, record);
  /** @type {ManagedGroup} */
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

const components = new ComponentCycle({
  registry,
  components: () => (agent.shadow ? ids.filter(id => id === 'hub') : ids),
  groups,
  coordinator,
  incidents,
  transactions,
  monitor: healthState,
  ports: portRows,
  state,
  start,
  stop,
  report: (id, outcome, level) => event(id, 'watchdog', outcome, level),
});

function verifyPlatformTrial() {
  for (const id of ids) {
    if (trialChecks.has(id)) continue;
    trialChecks.set(id, 'checking');
    void coordinator
      .run([id], 'reconcile', async () => {
        const current = await state(id);
        if (current?.desired === 'running') await lifecycle.verifyTrial(id, current.active);
        trialChecks.set(id, 'verified');
      })
      .catch(error => {
        trialChecks.set(id, 'failed');
        return event(id, 'preflight', startupReason(error), 'error');
      });
  }
}

const versionCleanup = new VersionCleanup({
  incidents,
  busy: () => coordinator.closing || coordinator.hasMaintenance,
  removed: () => event('system', 'install-cleanup', 'completed'),
  clean: installationCleaner({
    registry,
    components: ids,
    platformBuildId,
    coordinator,
    recovering: async id =>
      restoreState.report.status !== 'clear' || Boolean((await restoreRecord(ids)) || (await readTransaction(id))),
  }),
});

/** @param {ComponentId} id @param {string} capability @param {number} [version] @param {string} [expectedBuildId] */
async function clusterComponent(id, capability, version = 1, expectedBuildId) {
  const active = (await state(id))?.active;
  if (!active) throw rejected('The device component is not installed.');
  if (expectedBuildId && active.buildId !== expectedBuildId)
    throw rejected('The device component changed during the operation.');
  const folder = codeDir(id, active.buildId);
  const manifest = await verifyRelease(folder, id);
  if (manifest.buildId !== active.buildId || Reflect.get(manifest, capability) !== version) {
    throw rejected('Update the device component to support this operation.');
  }
  return join(folder, componentSpec(registry, id).entry);
}

function lightingRecoveryHeld() {
  return restoreState.holds('lighting') || lightingPreparation.held || transactions.blocksRuntime('lighting');
}

async function ensureEnrollmentReady() {
  if (
    maintenance?.pending() ||
    restoreState.report.status !== 'clear' ||
    lightingPreparation.held ||
    (await exists(join(install, 'platform.transaction')))
  ) {
    throw rejected('Finish existing HomeHub maintenance before joining in shadow mode.');
  }
  for (const app of ids.filter(component => component !== 'hub')) {
    if ((await state(app))?.desired === 'running' || groups.has(app)) {
      throw rejected('Stop all managed hardware components before enabling shadow mode.');
    }
  }
  const rows = await portRows();
  const hardwarePorts = Object.entries(registry.ports)
    .filter(([component]) => component !== 'hub')
    .map(([, port]) => port);
  if (!rows || rows.some(row => hardwarePorts.includes(row.port))) {
    throw rejected('Hardware ports are in use or their ownership could not be verified.');
  }
}

/** @param {string[]} args */
async function lanAccount(args) {
  if (!lanAccess) throw rejected('LAN account storage is unavailable');
  const [action = '', name, role, resources] = args;
  try {
    return await lanAccess.update(action, name, role, resources);
  } catch (error) {
    throw rejected(
      error instanceof Error && /^(Use lan-account|Invalid LAN role|LAN account not found)/.test(error.message)
        ? error.message
        : 'LAN account operation failed',
      error,
    );
  }
}

/** @param {string[]} args */
function getOperations([id]) {
  if (!maintenance) throw rejected('Maintenance operations journal is unavailable');
  if (id && !safeId(id)) throw rejected('Invalid operation ID');
  return maintenance.get(id);
}

/** @param {string[]} args @param {boolean} keyed */
function enqueueOperation(args, keyed) {
  if (!maintenance || coordinator.closing) throw rejected('Maintenance operations are unavailable');
  const request = maintenanceRequest(args, keyed);
  if (agent.shadow && !['backup', 'stop'].includes(request.action))
    throw rejected('The operation is unavailable in shadow mode.');
  const target = argument(request.args, 0);
  if (target !== 'all') validate(target);
  if (lightingPreparation.held && ['all', 'lighting'].includes(target)) {
    throw rejected('Release the Lighting DEV preparation before maintenance.');
  }
  return maintenance.enqueue(request.action, request.args, request.requestId);
}

/** @param {'dev-lighting-prepare' | 'dev-lighting-release'} command @param {string[]} args */
function changeLightingPreparation(command, [id, value]) {
  if (id !== 'lighting' || value === undefined || !safeId(value))
    throw rejected('Use a Lighting component and a valid preparation ID.');
  validate(id);
  return runMaintenance([id], command, async () => {
    if (command === 'dev-lighting-prepare') {
      if (maintenance?.pending() || restoreState.active || (await exists(join(install, 'platform.transaction')))) {
        throw rejected('Platform or component maintenance is in progress.');
      }
      const result = await lightingPreparation.prepare(value);
      await event(id, 'dev-lighting-prepare', 'quiesced');
      return result;
    }
    const result = await lightingPreparation.release(value);
    healthState.clearFailure(id);
    await event(id, 'dev-lighting-release', 'released');
    return result;
  });
}

async function shutdown() {
  if (lightingPreparation.held) throw rejected('Release the Lighting DEV preparation before shutting down Platform.');
  if (maintenance?.pending() || restoreState.active) throw rejected('Component is busy');
  coordinator.beginShutdown();
  try {
    await lightingPilot.pilot.close();
    await coordinator.waitForIdle();
  } catch (error) {
    coordinator.cancelShutdown();
    throw error;
  }
  lan.shutdown();
  await webUi.close();
  await dreameHistory.close();
  await dreameReplica.close();
  await dreamePilot.close();
  await agent.close();
  await Promise.all(ids.map(id => stop(id).catch(error => event(id, 'shutdown', faultCode(error), 'error'))));
  closePortReader();
  const eventsPending = await eventJournal.drain();
  await activityLog.flush();
  if (eventsPending) process.stderr.write(`HomeHub shutdown: ${eventsPending} events could not be saved.\n`);
  setTimeout(() => process.exit(0), 120);
  return { supervisor: false, ...(eventsPending && { eventsPending }) };
}

const dispatch = createSupervisorDispatcher(
  {
    ping: () => ({ supervisor: true }),
    status,
    support,
    events: () => events(),
    ...clusterCommands({
      agent,
      dreame: dreameReplica,
      dreamePilot,
      dreameHistory,
      historyContext,
      pilot: lightingPilot.pilot,
      pilotStatus: () => lightingPilot.status(),
      ids,
      runMaintenance,
      ensureEnrollmentReady,
      shutdownGateway: () => lan.shutdown(),
      executable: clusterComponent,
    }),
    'lan-status': () => lan.status(),
    'open-target': openTarget,
    'open-target-pin': async args => {
      await saveOpenPin(openPinFile, argument(args, 0));
      return openTarget();
    },
    'lan-account': lanAccount,
    'web-ui': args =>
      webUi.command(args).catch(error => {
        if (error?.expose) throw error;
        throw rejected('Web UI operation failed. Check the configured feed or local release and cache.', error);
      }),
    operations: getOperations,
    'queue-operation': args => enqueueOperation(args, false),
    'queue-operation-keyed': args => enqueueOperation(args, true),
    'queue-operation-clock': args => enqueueOperation(args, true),
    'dreame-shortcuts': ([id]) => dreameShortcuts(id, runMaintenance, lifecycle.transition),
    'dev-lighting-status': () => lightingPreparation.report,
    'dev-lighting-prepare': args => changeLightingPreparation('dev-lighting-prepare', args),
    'dev-lighting-release': args => changeLightingPreparation('dev-lighting-release', args),
    ...backupCommands({ registry, runMaintenance, lifecycle, recovery: restoreState }),
    ...lifecycleCommands(registry, lifecycle, shutdown),
  },
  async () => ({ trial: await platformIsTrial(), shadow: agent.shadow }),
);

async function checkMaintenanceJournal() {
  if (maintenance) return maintenance.flush();
  if (Date.now() < nextJournalRead) return;
  nextJournalRead = Date.now() + 5000;
  try {
    maintenance = await operations(
      stateDir,
      (action, args) => dispatch(action, args, 'web'),
      reportFailure,
      ({ id, action, args: [target = ''] }, code) =>
        activityLog.record(source(target), {
          level: ['started', 'completed'].includes(code) ? 'info' : 'error',
          action,
          code,
          run: id,
        }),
    );
    incidents.succeeded('system', 'operations-journal', 0);
  } catch (error) {
    incidents.failed('system', 'operations-journal', error);
  }
}

await init();
await agent.load();
await dreameReplica.load();
await dreamePilot.load();
await dreameHistory.load();
await lightingPilot.pilot.load();
await lightingPreparation.load();
await events();
try {
  automaticBackup.configure(await optional(join(data, 'backup-policy.json'), null));
} catch {
  await event('system', 'backup-auto', 'invalidPolicy', 'error');
}
if (!trial) await checkMaintenanceJournal();
async function initializeRecovery() {
  await restoreState.check(true);
  await Promise.all(ids.filter(id => !restoreState.holds(id)).map(id => transactions.check(id)));
}
/**
 * A pass of a cloud worker that the loop does not wait for. The worker shows a lost connection or a
 * missing approval as its own state, so what still rejects here is a fault.
 * @param {string} action @param {Promise<unknown> | null | undefined | void} pass
 */
function worker(action, pass) {
  if (pass) void incidents.watch('system', action, () => pass);
}
const applicationSync = new ApplicationSync(
  applicationTasks({ aircare: componentPort(registry, 'aircare') }),
  [
    {
      component: 'dreame',
      name: 'replica',
      run: () => dreameReplica.tick(scope => agent.replicaApi(scope), dreameShortcutEngine, agent.gate),
    },
  ],
  {
    gate: agent.gate,
    coordinator,
    incidents,
    folder(id) {
      const group = groups.get(id);
      return group && alive(group.app) ? group.dataDir : null;
    },
    api: () => (agent.shadow ? null : agent.replicaApi()),
  },
);
const turn = new SupervisorTurn(
  {
    closing: () => coordinator.closing,
    always: [
      { name: 'gateway', detached: true, run: () => lan.tick() },
      { name: 'event-journal', detached: true, run: () => eventJournal.flush() },
    ],
    trial: platformIsTrial,
    duringTrial: [{ name: 'trial-verification', run: verifyPlatformTrial }],
    recovery: { name: 'recovery', run: initializeRecovery },
    ordinary: [
      { name: 'cloud-agent', run: () => worker('cloud-agent', agent.tick()) },
      {
        name: 'dreame-pilot',
        run: () =>
          worker(
            'dreame-pilot',
            dreamePilot.tick(() => agent.dreameCloudPilotContext()),
          ),
      },
      { name: 'dreame-history', run: () => worker('dreame-history', dreameHistory.tick(historyContext())) },
      ...applicationSync.steps(),
      {
        name: 'web-ui',
        run: () => {
          if (!agent.shadow && lan.status().listening) webUi.tick();
        },
      },
      {
        name: 'automatic-backup',
        detached: true,
        run: () => {
          if (restoreState.report.status === 'clear' && !coordinator.closing) return automaticBackup.tick();
        },
      },
      { name: 'install-cleanup', detached: true, run: () => versionCleanup.tick() },
      { name: 'restore-recovery', detached: true, run: () => restoreState.tick() },
      { name: 'operations-journal', run: checkMaintenanceJournal },
      { name: 'components', run: () => components.tick() },
    ],
  },
  incidents,
);
if (!trial) await turn.recover();
const server = rpcServer(await token(), webToken, dispatch, reportFailure);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(pipe, () => resolve(undefined));
});
lightingPilot.start(() => turn.recoveryDone);
const dreameManualTimer = setInterval(() => {
  void incidents.watch('system', 'dreame-manual', () => dreameHistory.wakeManual(historyContext));
}, 200);
dreameManualTimer.unref();
// A bell or a changed cloud head wakes the loop instead of waiting out the pause, but never
// faster than four turns a second.
let wakeLoop = () => {};
let turnStarted = 0;
const sleepUntilWoken = (/** @type {number} */ milliseconds) =>
  new Promise(resolve => {
    let timer = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timer);
      wakeLoop = () => {};
      resolve(undefined);
    }
    wakeLoop = () => {
      clearTimeout(timer);
      timer = setTimeout(done, Math.max(0, 250 - (performance.now() - turnStarted)));
    };
  });
agent.onWake(() => wakeLoop());
agent.gate.onOutcome((scope, error) => {
  const id = scope.startsWith('dreame') ? 'dreame' : scope;
  if (error === undefined) incidents.succeeded(id, 'sync:' + scope);
  else incidents.failed(id, 'sync:' + scope, error, syncPatience);
});
while (true) {
  turnStarted = performance.now();
  await turn.run();
  await sleepUntilWoken(2500);
}

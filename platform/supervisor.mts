import { promises as fs } from 'node:fs';
import { dreameRunEndpoint } from './cluster/dreame-run-endpoint.mts';
import { userInfo } from 'node:os';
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
  removeInterruptedWrites,
  runtime,
  safeId,
  stateDir,
  write,
} from './paths.mts';
import { trustedRelease as verifyRelease } from './release-trust.mts';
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
import { componentReport, gatewayTarget, supportReport, type Inspection } from './supervisor-status.mts';
import { SupervisorTurn } from './supervisor-turn.mts';
import { Incidents } from './incidents.mts';
import { clusterCommands } from './cluster/supervisor-commands.mts';
import { gatewayAccess, gatewayTls } from './gateway-access.mts';
import { listenGateway } from './gateway.mts';
import { gatewayWebUi } from './gateway-web-ui.mts';
import { gatewayListeners, noGateway, readGatewayConfiguration } from './gateway-listeners.mts';
import { gatewayBinding, gatewayFailure, verifyGatewayInterface } from './gateway-network.mts';
import { lanPage } from './gateway-policy.mts';
import { operations } from './operations.mts';
import { installationCleaner } from './installation-cleaner.mts';
import { requireDataSchema, requireGeneration } from './data-schema.mts';
import { createLifecycle, startupReason } from './lifecycle.mts';
import { dreameShortcuts } from './dreame-maintenance.mts';
import { chooseOpenTarget, readOpenPin, saveOpenPin } from './open-target.mts';
import { recoverDirectory } from './directory-replacement.mts';
import { recoverRestore, restoreRecord } from './restore-journal.mts';
import { processEvents } from './diagnostics.mts';
import { fault, faultCode, faults, publicFault, recordFault } from './faults.mts';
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
import { event, eventJournal, events, onEvent } from './events.mts';
import { openActivityLog, readActivity } from './activity.mts';
import { ProblemLog } from './problem-log.mts';
import { systemConditions } from './system-conditions.mts';
import { beginTransaction, endTransaction, init, metadata, readTransaction, state, token } from './state.mts';
import { ShadowAgent } from './cluster/agent.mts';
import { DreameReplica, dreameReplicaEndpoint } from './cluster/dreame-replica.mts';
import { DreameHistoryWorker } from './cluster/dreame-history-run.mts';
import { applicationTasks } from './cluster/application-tasks.mts';
import { HomeRules, homeRuleCommands, hubDevices } from './cluster/home-rules.mts';
import { ScheduleWatch } from './cluster/schedule-watch.mts';
import { readSafety } from './cluster/sync-gate.mts';

import { componentPort, componentSpec } from './runtime-contract.mts';

import type { ComponentId } from './runtime-contract.mts';
import type { Registry } from './runtime-contract.mts';
import type { VersionPointer } from './component-state.mts';
import type { ReleaseIdentity } from './release-contract.mts';
import type { ManagedGroup } from './component-cycle.mts';
import type { PortRows } from './component-cycle.mts';

const registry = await loadRegistry();
enablePortReader();
const ids = Object.keys(registry.apps);
const agent = new ShadowAgent(stateDir, install);
const dreameReplica = new DreameReplica(join(stateDir, 'dreame-replica'));
const dreameHistory = new DreameHistoryWorker(join(stateDir, 'dreame-history-run.json'));
const platformBuildId = basename(runtime);
let trial = process.env.HOMEHUB_PLATFORM_TRIAL === platformBuildId;
const trialChecks: Map<ComponentId, 'checking' | 'verified' | 'failed'> = new Map();
const webToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
const groups: Map<ComponentId, ManagedGroup> = new Map();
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
const problemsFile = join(stateDir, 'problems.json');
const problems = new ProblemLog({
  read: () => optional(problemsFile, null),
  write: value => write(problemsFile, value),
});
/** One line of the activity log. An error is also counted for whoever repairs the software. */
function logged(from: Parameters<typeof activityLog.record>[0], activity: unknown) {
  const accepted = activityLog.record(from, activity);
  if (accepted) problems.fault(from, accepted);
}
const source = (id: string) => (id === 'go2rtc' || ids.includes(id) ? id : 'platform');
onEvent((id, action, code, level) => logged(source(id), { level, action, code }));
onActivity(logged);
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
    // The run ledger is read again now and then even when its cloud head has not moved.
    quiet: () => agent.gate.current('dreame-run', readSafety),
    readLedger: <T,>(task: () => Promise<T>) => agent.gate.read('dreame-run', task),
  };
}
// Actions after which an installed version may no longer be selected.
const versionActions = new Set(['update', 'rollback', 'repair', 'restore']);
function runMaintenance<T>(targets: readonly ComponentId[], action: string, task: () => T | Promise<T>) {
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
const lifecycle = createLifecycle({
  registry,
  runMaintenance,
  start,
  stop,
  transactions,
  healthState,
  isRunning: id => Boolean(alive(groups.get(id)?.app)),
});
let lanAccess: Awaited<ReturnType<typeof gatewayAccess>> | undefined;
let maintenance: Awaited<ReturnType<typeof operations>> | undefined;
let nextJournalRead = 0;
const automaticBackup = new AutomaticBackup({
  registry,
  components: ids,
  incidents,
  busy: () => coordinator.hasMaintenance || lightingPreparation.held,
  installed: async () => (await Promise.all(ids.map(state))).some(Boolean),
  maintain: task => runMaintenance(ids, 'backup-auto', task),
});
async function reportFailure(error: unknown, action: string, component?: string | undefined, id?: string) {
  const record = fault(error, action, component, id);
  const result: import('./rpc.mts').Failure = publicFault(error, record);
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
function validate(id: ComponentId) {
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
async function inspect(id: ComponentId, rows: PortRows): Promise<Inspection> {
  let invalid = false; // Shown as stateCheckFailed.
  const current = await state(id).catch(() => {
    invalid = true;
    return null;
  });
  const group = groups.get(id);
  const processId = group && alive(group.app) ? (group.app.pid ?? null) : null;
  const health = healthState.describe(id, {
    desired: current?.desired ?? null,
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
    processId,
    health: { ...health, inMaintenance: coordinator.inMaintenance(id) },
    target: gatewayTarget(registry, id, {
      routable: health.routable,
      release: group?.release,
      held: agent.shadow || coordinator.closing,
    }),
  };
}

async function describe(id: ComponentId, rows: PortRows) {
  const inspected = await inspect(id, rows);
  const { current } = inspected;
  // Labels only. An installed version that cannot be read is reported when it is started.
  const version = async (pointer: VersionPointer | null | undefined) =>
    pointer ? metadata(codeDir(id, pointer.buildId)).catch(() => null) : null;
  const [active, previous] = await Promise.all([version(current?.active), version(current?.previous)]);
  return componentReport(
    registry,
    id,
    inspected,
    { active, previous },
    trial ? (trialChecks.get(id) ?? 'pending') : undefined,
  );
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
    cluster: agent.status(),
    restoreRecovery: restoreState.report,
    restoreResumeFailures: restoreState.resumeFailures,
    versionRecovery: transactions.report,
    operationJournal: maintenance?.status() ?? 'journalUnavailable',
    eventJournal: eventJournal.report,
    apps: await Promise.all(ids.map(id => describe(id, rows))),
  };
}

async function support() {
  return {
    apiVersion: 1,
    createdAt: new Date().toISOString(),
    ...supportReport(await status()),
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
// Every HTTPS listener of gateways.json shares the accounts and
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
        activity: activity => logged('gateway', activity),
        target: async id => (await inspect(id, await portRows())).target,
        homeComputer: (): boolean => lan.paths().some(({ path }) => path === 'remote'),
        // HomeHub always runs as the user who installed it (its scheduled task), never as SYSTEM.
        windowsUser: userInfo().username,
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

/** The running engine whose shortcuts the replica edits. */
function dreameShortcutEngine(
  device: string,
  floor: string,
  collection: import('./cluster/dreame-sync.mts').DreameCollection,
) {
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
async function stop(id: ComponentId) {
  const group = groups.get(id);
  const result = await stopGroup(id, group);
  groups.delete(id);
  healthState.forget(id);
  if (result?.forced && group?.release.gracefulStop === 1) void event(id, 'shutdown', 'forced');
  return result;
}
async function start(
  id: ComponentId,
  active: VersionPointer,
  verified?: ReleaseIdentity,
  config: Registry = registry,
  options: { probe?: boolean; stable?: boolean } = {},
) {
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
  const group: ManagedGroup = await startGroup(id, config, record, directory, folder, webToken, options.probe === true);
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

async function clusterComponent(id: ComponentId, capability: string) {
  const active = (await state(id))?.active;
  if (!active) throw rejected('The device component is not installed.');
  const folder = codeDir(id, active.buildId);
  const manifest = await verifyRelease(folder, id);
  if (manifest.buildId !== active.buildId || Reflect.get(manifest, capability) !== 1) {
    throw rejected('Update the device component to support this operation.');
  }
  return join(folder, componentSpec(registry, id).entry);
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

async function lanAccount(args: string[]) {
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

async function lanDevice([action, id]: string[]) {
  if (!lanAccess) throw rejected('LAN account storage is unavailable');
  if (action === 'remove' && id) {
    try {
      return await lanAccess.remove(id);
    } catch (error) {
      const missing = error instanceof Error && error.message === 'LAN device not found';
      throw rejected(missing ? error.message : 'LAN device operation failed', error);
    }
  }
  return { apiVersion: 1, devices: lanAccess.devices(lan.paths()) };
}

function getOperations([id]: string[]) {
  if (!maintenance) throw rejected('Maintenance operations journal is unavailable');
  if (id && !safeId(id)) throw rejected('Invalid operation ID');
  return maintenance.get(id);
}

function enqueueOperation(args: string[], keyed: boolean) {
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

function changeLightingPreparation(command: 'dev-lighting-prepare' | 'dev-lighting-release', [id, value]: string[]) {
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
    await coordinator.waitForIdle();
  } catch (error) {
    coordinator.cancelShutdown();
    throw error;
  }
  lan.shutdown();
  await webUi.close();
  await dreameHistory.close();
  await dreameReplica.close();
  await agent.close();
  await Promise.all(ids.map(id => stop(id).catch(error => event(id, 'shutdown', faultCode(error), 'error'))));
  closePortReader();
  await incidents.watch('system', 'problem-list', () => problems.flush(true));
  const eventsPending = await eventJournal.drain();
  await activityLog.flush();
  if (eventsPending) process.stderr.write(`HomeHub shutdown: ${eventsPending} events could not be saved.\n`);
  setTimeout(() => process.exit(0), 120);
  return { supervisor: false, ...(eventsPending && { eventsPending }) };
}

const hub = hubDevices(componentPort(registry, 'hub'));
const homeRules = new HomeRules({
  api: () => (agent.shadow ? null : agent.replicaApi()),
  gate: agent.gate,
  rank: () => agent.rank,
  devices: hub,
  failed: (action, error) => void incidents.failed('system', action, error, 0),
  acted: () => scheduleWatch.acted(),
});
const watchFile = join(stateDir, 'schedule-watch.json');
const scheduleWatch = new ScheduleWatch({
  rules: homeRules,
  report: async app => (alive(groups.get(app)?.app) && alive(groups.get('hub')?.app) ? hub.report(app) : null),
  dispatches: async since => {
    const api = agent.replicaApi();
    if (!api) throw new Error('No connection to the cloud');
    return api.householdScheduleResults(since);
  },
  rank: () => agent.rank,
  happened: occurrence => problems.happened(occurrence),
  storage: { read: () => optional(watchFile, null), write: value => write(watchFile, value) },
});
let nextConditions = 0;
/** Looks at this computer twice a minute, and writes what became known. */
async function checkConditions() {
  if (performance.now() >= nextConditions) {
    nextConditions = performance.now() + 30_000;
    problems.conditions(systemConditions(await status(), homeRules.clockError()));
  }
  await problems.flush();
}
const dispatch = createSupervisorDispatcher(
  {
    ping: () => ({ supervisor: true }),
    status,
    support,
    events: () => events(),
    problems: () => problems.view(),
    'problems-seen': ([mark]) => problems.seen(Number(mark)),
    ...clusterCommands({
      agent,
      dreame: dreameReplica,
      dreameHistory,
      historyContext,
      ids,
      runMaintenance,
      ensureEnrollmentReady,
      shutdownGateway: () => lan.shutdown(),
      executable: clusterComponent,
    }),
    ...homeRuleCommands(homeRules),
    'lan-status': () => lan.status(),
    'open-target': openTarget,
    'open-target-pin': async args => {
      await saveOpenPin(openPinFile, argument(args, 0));
      return openTarget();
    },
    'lan-account': lanAccount,
    'lan-device': lanDevice,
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
        logged(source(target), {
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
await dreameHistory.load();
await lightingPreparation.load();
await events();
// A list that cannot be read begins anew.
await incidents.watch('system', 'problem-list', () => problems.load());
await incidents.watch('system', 'schedule-watch', () => scheduleWatch.load());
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
 */
function worker(action: string, pass: Promise<unknown> | null | undefined | void) {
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
    rank: () => agent.rank,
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
      { name: 'dreame-history', run: () => worker('dreame-history', dreameHistory.tick(historyContext())) },
      ...applicationSync.steps(),
      { name: 'home-rules', detached: true, run: () => homeRules.tick() },
      {
        name: 'schedule-watch',
        detached: true,
        run: () => {
          if (!agent.shadow) return scheduleWatch.tick();
        },
      },
      { name: 'conditions', detached: true, run: checkConditions },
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
// Also in a trial: after an update the same process stays on, and may not start again for weeks.
for (const directory of [data, stateDir])
  await incidents.watch('system', 'interrupted-writes', () => removeInterruptedWrites(directory));
const server = rpcServer(await token(), webToken, dispatch, reportFailure);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(pipe, () => resolve(undefined));
});
const dreameManualTimer = setInterval(() => {
  void incidents.watch('system', 'dreame-manual', () => dreameHistory.wakeManual(historyContext));
}, 200);
dreameManualTimer.unref();
// A bell or a changed cloud head wakes the loop instead of waiting out the pause, but never
// faster than four turns a second.
let wakeLoop = () => {};
let turnStarted = 0;
const sleepUntilWoken = (milliseconds: number) =>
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

import { sameVersion, type ComponentState, type VersionPointer } from './component-state.mts';
import { recoveryDecision, type HealthMonitor, type PortListener } from './health-monitor.mts';
import type { Incidents } from './incidents.mts';
import { startupReason } from './lifecycle.mts';
import type { OperationCoordinator } from './operation-coordinator.mts';
import { alive, health, heartbeat, recoverCameraEngine, type Group } from './processes.mts';
import type { ComponentId, Registry } from './runtime-contract.mts';
import type { TransactionManager } from './transaction-manager.mts';

/** The processes of an application that this supervisor started. */
export type ManagedGroup = Group & {
  active?: VersionPointer;
  startedAt?: string;
  stableSince?: number | null;
  healthWindow?: ReturnType<typeof recoveryDecision>;
};

/** Null means that the ownership of the ports is unknown. */
export type PortRows = readonly PortListener[] | null;

export interface CycleServices {
  registry: Registry;
  /** The applications that this supervisor may run now. */
  components(): readonly ComponentId[];
  groups: ReadonlyMap<ComponentId, ManagedGroup>;
  coordinator: Pick<OperationCoordinator, 'onlineMaintenance' | 'canReconcile' | 'blocksRouting' | 'run'>;
  incidents: Pick<Incidents, 'watch'>;
  transactions: Pick<TransactionManager, 'check' | 'blocksRuntime'>;
  monitor: Pick<HealthMonitor, 'record' | 'fail' | 'clearFailure' | 'isBackoff'>;
  ports(): Promise<PortRows>;
  state(id: ComponentId): Promise<ComponentState | null>;
  start(id: ComponentId, active: VersionPointer): Promise<unknown>;
  stop(id: ComponentId): Promise<unknown>;
  report(id: ComponentId, outcome: string, level?: 'error'): Promise<unknown>;
  /** The process functions, replaced in tests. */
  tools?: Tools;
}

const processTools = { alive, health, heartbeat, recoverEngine: recoverCameraEngine };
export type Tools = typeof processTools;

const stableAfter = 60_000;

/** Brings every application to the state that was chosen for it: started, stopped or restarted. */
export class ComponentCycle {
  readonly #services: CycleServices;
  readonly #tools: Tools;

  constructor(services: CycleServices) {
    this.#services = services;
    this.#tools = services.tools ?? processTools;
  }

  /** Waits only for the health samples. An application that starts or stops continues by itself. */
  async tick(): Promise<void> {
    const { coordinator, incidents, components, ports } = this.#services;
    // One reading of the ports serves the whole turn.
    let reading: Promise<PortRows> | undefined;
    const rows = () => (reading ??= ports());
    const samples: Promise<boolean>[] = [];
    for (const id of components()) {
      // During an online backup, or while a cloud pass owns the application for several turns, its
      // processes are left alone but its health stays current.
      if (coordinator.onlineMaintenance(id) || !coordinator.canReconcile(id)) {
        const sample = this.#sample(id, rows);
        if (sample) samples.push(sample);
        continue;
      }
      void coordinator
        .run([id], 'reconcile', () => incidents.watch(id, 'reconcile', () => this.#reconcile(id, rows)))
        .catch(() => false); // Maintenance took the application first; the next turn asks again.
    }
    await Promise.all(samples);
  }

  #sample(id: ComponentId, rows: () => Promise<PortRows>) {
    const { registry, groups, coordinator, incidents, monitor } = this.#services;
    const group = groups.get(id);
    if (!group || !this.#tools.alive(group.app) || coordinator.blocksRouting(id)) return null;
    const online = coordinator.onlineMaintenance(id);
    return incidents.watch(id, 'health', async () => {
      const owners = await rows();
      if (!owners) return;
      const result = await this.#tools.health(id, registry, group, owners);
      if (groups.get(id) !== group || coordinator.blocksRouting(id)) return;
      monitor.record(id, result);
      // Any other owner of the application renews the heartbeat itself.
      if (online) await this.#tools.heartbeat(id, group);
    });
  }

  async #reconcile(id: ComponentId, rows: () => Promise<PortRows>) {
    const { groups, transactions, monitor, state, start, stop, report } = this.#services;
    await transactions.check(id);
    if (transactions.blocksRuntime(id)) return void (await stop(id));
    const current = await state(id);
    const group = groups.get(id);
    if (group && (current?.desired !== 'running' || !sameVersion(group.active, current.active)))
      return void (await stop(id));
    if (current?.desired !== 'running') return;
    if (group && this.#tools.alive(group.app)) return this.#supervise(id, group, rows);
    if (group) return this.#restart(id, 'processExited');
    if (monitor.isBackoff(id)) return;
    try {
      await start(id, current.active);
      await report(id, 'started');
    } catch (error) {
      const reason = startupReason(error);
      monitor.fail(id, reason);
      await report(id, reason, 'error');
    }
  }

  async #supervise(id: ComponentId, group: ManagedGroup, rows: () => Promise<PortRows>) {
    const { registry, incidents, monitor } = this.#services;
    const owners = await rows();
    if (!owners) {
      monitor.record(id, { live: null, ready: null, reason: 'networkOwnershipUnavailable' });
      return;
    }
    const result = await this.#tools.health(id, registry, group, owners);
    monitor.record(id, result);
    if (group.startEngine)
      await incidents.watch(id, 'engine-restart', () => this.#tools.recoverEngine(registry, group, owners, result));
    if (result.ready) {
      group.stableSince ??= Date.now();
      if (Date.now() - group.stableSince >= stableAfter) monitor.clearFailure(id);
    } else group.stableSince = null;
    group.healthWindow = recoveryDecision(group.healthWindow, result, Date.now());
    if (group.healthWindow.restart) return this.#restart(id, result.reason ?? 'unhealthy');
    await this.#tools.heartbeat(id, group);
  }

  /** Stops what is left of the application. A later turn starts it, after the back-off. */
  async #restart(id: ComponentId, reason: string) {
    await this.#services.stop(id);
    this.#services.monitor.fail(id, reason);
    await this.#services.report(id, reason, 'error');
  }
}

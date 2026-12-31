import { join } from 'node:path';
import type { ControlPlane } from './cluster/control-plane.mts';
import { confirmEvery, confirmProjection, localFingerprint } from './cluster/local-change.mts';
import { replicaScope } from './cluster/settings-replica.mts';
import type { Scope, SyncGate } from './cluster/sync-gate.mts';
import type { Incidents } from './incidents.mts';
import type { OperationCoordinator } from './operation-coordinator.mts';
import type { ComponentId } from './runtime-contract.mts';
import type { TurnStep } from './supervisor-turn.mts';

// Keeps what an application shares with the home's other computers up to date. An application
// registers its tasks (cluster/application-tasks.mts); nothing here knows a particular one.

export interface SyncTask {
  component: ComponentId;
  scope: Scope;
  /** What the application writes for this task. A change makes the task due at once. */
  files: readonly string[];
  /**
   * Answers false when work is left for another pass. rank is how many computers of the home carry out
   * something shared before this one tries: the home computer has 0, and each of the others waits a little.
   */
  read(folder: string, api: ControlPlane, rank: number): Promise<unknown>;
  /** The cloud's copy, if the application trusts it only for a few seconds after its readAt. */
  timed?: string;
  /** Whether the cloud must be read now even if nothing is known to have changed. */
  urgent?(folder: string): Promise<boolean>;
  /** The least time between two reads, in milliseconds. */
  spacing?: number;
}

/** Work that decides by itself when to read, and that must not share the application's folder with a task. */
export interface SyncWorker {
  component: ComponentId;
  name: string;
  run(): unknown;
}

export interface SyncServices {
  gate: Pick<SyncGate, 'local' | 'due' | 'current' | 'read'>;
  coordinator: Pick<OperationCoordinator, 'canReconcile' | 'run'>;
  incidents: Pick<Incidents, 'watch'>;
  /** The data folder of a running application. */
  folder(id: ComponentId): string | null;
  /** Null without a fresh approval, and always in shadow mode. */
  api(): ControlPlane | null;
  rank(): number;
}

/** How long the cloud may be unreachable before a failed read is worth reporting. */
export const syncPatience = 300_000;

// The gate has reported a failed read, and being refused the component is expected: maintenance or
// another pass owns it now, and the next turn asks again.
const reportedElsewhere = () => {};

export class ApplicationSync {
  readonly #tasks: readonly SyncTask[];
  readonly #workers: readonly SyncWorker[];
  readonly #services: SyncServices;
  readonly #earliest = new Map<Scope, number>();
  /** When the application's copy was last known to be the cloud's current one. */
  readonly #confirmed = new Map<Scope, number>();

  constructor(tasks: readonly SyncTask[], workers: readonly SyncWorker[], services: SyncServices) {
    this.#tasks = tasks;
    this.#workers = workers;
    this.#services = services;
  }

  /** One step for each application, so that one that fails does not delay the others. */
  steps(): TurnStep[] {
    const components = new Set([...this.#workers, ...this.#tasks].map(({ component }) => component));
    return [...components].map(id => ({ name: 'sync-' + id, run: () => this.#pass(id) }));
  }

  async #pass(id: ComponentId): Promise<void> {
    const { gate, coordinator, incidents, folder, api } = this.#services;
    const tasks = this.#tasks.filter(task => task.component === id);
    const workers = this.#workers.filter(worker => worker.component === id);
    const directory = folder(id);
    // An update gives the application a new folder, which does not hold every copy of the old one. The folder is
    // therefore a part of what changed here, and each copy is read again for it.
    if (directory)
      for (const task of tasks)
        gate.local(task.scope, directory + '|' + (await localFingerprint(directory, task.files)));
    // The application may have stopped or been updated while its files were read.
    const cloud = directory && folder(id) === directory && coordinator.canReconcile(id) ? api() : null;
    const work: (() => Promise<unknown>)[] = workers.map(
      ({ name, run }) =>
        () =>
          incidents.watch(id, name, run),
    );
    if (cloud && directory)
      for (const task of tasks) {
        // Within its spacing a task neither reads nor confirms.
        if (performance.now() < (this.#earliest.get(task.scope) ?? 0)) continue;
        if (gate.due(task.scope) || (await task.urgent?.(directory)))
          work.push(() => this.#read(task, directory, cloud));
        else if (this.#unconfirmed(task)) work.push(() => this.#confirm(task, directory, cloud));
      }
    if (!work.length || !coordinator.canReconcile(id)) return;
    // One pass owns the application's folder at a time, so all its work shares that pass.
    void coordinator.run([id], 'reconcile', () => Promise.allSettled(work.map(run => run()))).catch(reportedElsewhere);
  }

  #read(task: SyncTask, directory: string, api: ControlPlane) {
    this.#earliest.set(task.scope, performance.now() + (task.spacing ?? 0));
    return this.#services.gate.read(task.scope, async () => {
      const complete = await task.read(directory, api, this.#services.rank());
      this.#confirmed.set(task.scope, performance.now());
      return complete;
    });
  }

  // While the cloud's heads prove that a timed copy is still the latest, its stamp is renewed
  // locally and no request is made.
  #unconfirmed({ scope, timed }: SyncTask) {
    if (!timed || !this.#services.gate.current(scope)) return false;
    return performance.now() - (this.#confirmed.get(scope) ?? -Infinity) >= confirmEvery;
  }

  #confirm({ component, scope, timed = '' }: SyncTask, directory: string, api: ControlPlane) {
    const { gate, incidents, rank } = this.#services;
    const renew = async () => {
      // Asked again under the application's lock: a change may have been announced meanwhile.
      if (gate.current(scope) && (await confirmProjection(join(directory, timed), replicaScope(api), rank())))
        this.#confirmed.set(scope, performance.now());
    };
    return incidents.watch(component, 'confirm:' + scope, renew, syncPatience);
  }
}

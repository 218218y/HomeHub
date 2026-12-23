import type { ShadowAgent } from './cluster/agent.mts';
import { LightingPilot } from './cluster/lighting-pilot.mts';
import type { ComponentState } from './component-state.mts';
import type { Incidents } from './incidents.mts';
import type { OperationCoordinator } from './operation-coordinator.mts';

export interface PilotHostServices {
  agent: Pick<ShadowAgent, 'lightingContext'>;
  coordinator: Pick<OperationCoordinator, 'canReconcile' | 'run'>;
  incidents: Pick<Incidents, 'watch'>;
  /** The last known answer, for the status. */
  trial(): boolean;
  checkTrial(): Promise<boolean>;
  checkTransaction(): Promise<unknown>;
  /** Recovery or a development preparation owns Lighting. */
  held(): boolean;
  state(): Promise<ComponentState | null>;
  executable(buildId: string): Promise<string>;
}

const interval = 750;

/** Runs the Lighting power pilot with the installed Lighting version, whenever nothing else owns Lighting. */
export class LightingPilotHost {
  readonly pilot: LightingPilot;
  readonly #services: PilotHostServices;

  constructor(file: string, services: PilotHostServices) {
    this.#services = services;
    this.pilot = new LightingPilot(file, services.agent, () => this.#runtime());
  }

  status() {
    return this.pilot.status(this.#services.trial() || this.#services.held());
  }

  /** `ready` says whether the supervisor has finished its recovery. */
  start(ready: () => boolean): void {
    const { trial, coordinator, incidents } = this.#services;
    setInterval(() => {
      if (!ready() || trial() || !this.pilot.configured || !coordinator.canReconcile('lighting')) return;
      void coordinator
        .run(['lighting'], 'reconcile', () => incidents.watch('lighting', 'pilot', () => this.pilot.tick()))
        .catch(() => false); // Maintenance took Lighting first; the timer asks again.
    }, interval).unref();
  }

  async #runtime() {
    const { checkTrial, checkTransaction, held, state, executable } = this.#services;
    if (await checkTrial()) return null;
    await checkTransaction();
    if (held()) return null;
    const active = (await state())?.active;
    return active ? { buildId: active.buildId, executable: () => executable(active.buildId) } : null;
  }
}

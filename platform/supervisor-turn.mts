import type { Incidents } from './incidents.mts';

export interface TurnStep {
  name: string;
  run: () => unknown;
  /** The turn does not wait for this step. It is not started again while it is still running. */
  detached?: boolean;
}

export interface TurnPlan {
  closing: () => boolean;
  always: readonly TurnStep[];
  trial: () => Promise<boolean>;
  duringTrial: readonly TurnStep[];
  /** What must succeed once before the ordinary steps may touch a component. */
  recovery: TurnStep;
  ordinary: readonly TurnStep[];
}

export class SupervisorTurn {
  readonly #plan: TurnPlan;
  readonly #incidents: Pick<Incidents, 'watch'>;
  readonly #running = new Set<string>();
  #recoveryDone = false;

  constructor(plan: TurnPlan, incidents: Pick<Incidents, 'watch'>) {
    this.#plan = plan;
    this.#incidents = incidents;
  }

  get recoveryDone(): boolean {
    return this.#recoveryDone;
  }

  /** At startup a failure here is fatal, so it is not contained like the steps of a turn. */
  async recover(): Promise<void> {
    await this.#plan.recovery.run();
    this.#recoveryDone = true;
  }

  /** Never rejects: one failing step stops neither the steps after it nor the supervisor. */
  async run(): Promise<void> {
    const { closing, always, trial, duringTrial, recovery, ordinary } = this.#plan;
    if (closing()) return;
    await this.#all(always);
    let inTrial = true;
    // An unknown trial state permits neither branch.
    if (
      !(await this.#contain('platform-trial', async () => {
        inTrial = await trial();
      }))
    )
      return;
    if (inTrial) return this.#all(duringTrial);
    if (!this.#recoveryDone && !(await this.#contain(recovery.name, () => this.recover()))) return;
    await this.#all(ordinary);
  }

  async #all(steps: readonly TurnStep[]): Promise<void> {
    for (const { name, run, detached } of steps) {
      if (this.#plan.closing()) return;
      const attempt = this.#contain(name, run);
      if (!detached) await attempt;
    }
  }

  async #contain(name: string, run: () => unknown): Promise<boolean> {
    if (this.#running.has(name)) return false;
    this.#running.add(name);
    try {
      return await this.#incidents.watch('system', 'loop:' + name, run);
    } finally {
      this.#running.delete(name);
    }
  }
}

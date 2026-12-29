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

// Longer than any step takes when it still works, a slow start of a component included.
const longestWait = 300_000;
// A wait that ends later than this was not a wait: the computer slept, or the whole process stood still.
const suspended = 1_000;

export class SupervisorTurn {
  readonly #plan: TurnPlan;
  readonly #incidents: Pick<Incidents, 'watch' | 'failed'>;
  readonly #longestWait: number;
  readonly #clock: () => number;
  readonly #running = new Set<string>();
  #recoveryDone = false;

  constructor(
    plan: TurnPlan,
    incidents: Pick<Incidents, 'watch' | 'failed'>,
    wait = longestWait,
    clock: () => number = () => performance.now(),
  ) {
    this.#plan = plan;
    this.#incidents = incidents;
    this.#longestWait = wait;
    this.#clock = clock;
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

  /**
   * A step that never ends is reported and left behind. It is not started again while it is still
   * running, so its component waits for it, and only its component.
   */
  async #contain(name: string, run: () => unknown): Promise<boolean> {
    if (this.#running.has(name)) return false;
    this.#running.add(name);
    const action = 'loop:' + name;
    const attempt = this.#incidents.watch('system', action, run).finally(() => this.#running.delete(name));
    let timer: NodeJS.Timeout | undefined;
    const stuck = new Promise<false>(resolve => {
      const arm = () => {
        const asked = this.#clock();
        timer = setTimeout(() => {
          // The step could not run either while the computer slept, so it gets a whole wait again.
          if (this.#clock() - asked - this.#longestWait > suspended) return arm();
          const message = name + ' has not finished and is no longer waited for';
          this.#incidents.failed('system', action, Object.assign(new Error(message), { code: 'STEP_UNFINISHED' }));
          resolve(false);
        }, this.#longestWait);
        timer.unref();
      };
      arm();
    });
    try {
      return await Promise.race([attempt, stuck]);
    } finally {
      clearTimeout(timer);
    }
  }
}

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

// A step that keeps failing is reported once, and so is its return: the event journal
// is short, and a turn every 2.5 seconds must not push the other events out of it.
const quietPeriod = 60_000;

export class SupervisorTurn {
  readonly #plan: TurnPlan;
  readonly #failed: (step: string, error: unknown) => void;
  readonly #recovered: (step: string) => void;
  readonly #clock: () => number;
  readonly #running = new Set<string>();
  readonly #failedAt = new Map<string, number>();
  #recoveryDone = false;

  constructor(plan: TurnPlan, failed: (step: string, error: unknown) => void, recovered: (step: string) => void,
    clock: () => number = () => performance.now()) {
    this.#plan = plan;
    this.#failed = failed;
    this.#recovered = recovered;
    this.#clock = clock;
  }

  get recoveryDone(): boolean { return this.#recoveryDone; }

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
    if (!await this.#contain('platform-trial', async () => { inTrial = await trial(); })) return;
    if (inTrial) return this.#all(duringTrial);
    if (!this.#recoveryDone && !await this.#contain(recovery.name, () => this.recover())) return;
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
      await run();
      const failedAt = this.#failedAt.get(name);
      if (failedAt !== undefined && this.#clock() - failedAt >= quietPeriod) {
        this.#failedAt.delete(name);
        this.#recovered(name);
      }
      return true;
    } catch (error) {
      const known = this.#failedAt.has(name);
      this.#failedAt.set(name, this.#clock());
      if (!known) this.#failed(name, error);
      return false;
    } finally { this.#running.delete(name); }
  }
}

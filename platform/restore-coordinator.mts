type RecoveryStatus =
  'clear' | 'recovering' | 'recoveryRequired' | 'journalUnavailable' | 'journalMissing' | 'cleanupPending';

export interface RecoveryReport {
  readonly status: RecoveryStatus;
  readonly components: readonly string[];
}

interface RestoreRecord {
  readonly entries: readonly { readonly id: string }[];
}

interface RestoreActions<Record extends RestoreRecord> {
  load(): Promise<Record | null>;
  recover(record: Record): Promise<void | 'committed' | 'cleanupPending'>;
  recovered(component: string, restart: boolean): Promise<void>;
}

export class RestoreCoordinator<Record extends RestoreRecord> {
  readonly #components: readonly string[];
  readonly #actions: RestoreActions<Record>;
  #report: RecoveryReport = { status: 'clear', components: [] };
  #resumeFailures: string[] = [];
  #attempt: Promise<void> | undefined;
  #nextCheck = 0;

  constructor(components: readonly string[], actions: RestoreActions<Record>) {
    this.#components = [...components];
    this.#actions = actions;
  }

  get report(): RecoveryReport {
    return this.#report;
  }
  get active(): boolean {
    return this.#attempt !== undefined;
  }
  get resumeFailures(): readonly string[] {
    return this.#resumeFailures;
  }

  holds(component: string): boolean {
    return this.#report.components.includes(component);
  }

  markFailed(components: readonly string[]): void {
    this.#report = { status: 'recoveryRequired', components: [...components] };
  }

  markCleanupPending(components: readonly string[]): void {
    this.#report = { status: 'cleanupPending', components: [...components] };
  }

  check(initial = false, restart = false): Promise<void> {
    this.#attempt ??= this.#recover(initial, restart).finally(() => {
      this.#attempt = undefined;
      this.#nextCheck = Date.now() + 5000;
    });
    return this.#attempt;
  }

  tick(now = Date.now()): Promise<void> | undefined {
    if (this.#report.status !== 'clear' && now >= this.#nextCheck) return this.check();
  }

  async #recover(initial: boolean, restart: boolean): Promise<void> {
    const before = this.#report;
    let record: Record | null;
    try {
      record = await this.#actions.load();
    } catch {
      this.#report = {
        status: 'journalUnavailable',
        components: before.components.length ? before.components : this.#components,
      };
      return;
    }
    if (!record) {
      if (before.status === 'cleanupPending') this.#report = { status: 'clear', components: [] };
      else if (!initial && before.status !== 'clear') this.#report = { ...before, status: 'journalMissing' };
      return;
    }
    const components = record.entries.map(entry => entry.id);
    this.#report = { status: 'recovering', components };
    let outcome;
    try {
      outcome = await this.#actions.recover(record);
    } catch {
      this.markFailed(components);
      return;
    }
    if (outcome === 'cleanupPending') {
      this.markCleanupPending(components);
      return;
    }
    this.#resumeFailures = [];
    if (outcome !== 'committed') {
      for (const component of components) {
        try {
          await this.#actions.recovered(component, restart);
        } catch {
          this.#resumeFailures.push(component);
        }
      }
    }
    this.#report = { status: 'clear', components: [] };
  }
}

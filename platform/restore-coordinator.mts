type RecoveryStatus = 'clear' | 'recovering' | 'recoveryRequired' | 'journalUnavailable' | 'journalMissing';

export interface RecoveryReport {
  readonly status: RecoveryStatus;
  readonly components: readonly string[];
}

interface RestoreRecord {
  readonly entries: readonly { readonly id: string }[];
}

interface RestoreActions<Record extends RestoreRecord> {
  load(): Promise<Record | null>;
  recover(record: Record): Promise<void>;
  recovered(component: string, restart: boolean): Promise<void>;
}

export class RestoreCoordinator<Record extends RestoreRecord> {
  readonly #components: readonly string[];
  readonly #actions: RestoreActions<Record>;
  #report: RecoveryReport = { status: 'clear', components: [] };
  #attempt: Promise<void> | undefined;
  #nextCheck = 0;

  constructor(components: readonly string[], actions: RestoreActions<Record>) {
    this.#components = [...components];
    this.#actions = actions;
  }

  get report(): RecoveryReport { return this.#report; }
  get active(): boolean { return this.#attempt !== undefined; }

  holds(component: string): boolean { return this.#report.components.includes(component); }

  markFailed(components: readonly string[]): void {
    this.#report = { status: 'recoveryRequired', components: [...components] };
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
    try { record = await this.#actions.load(); }
    catch {
      this.#report = { status: 'journalUnavailable', components: before.components.length ? before.components : this.#components };
      return;
    }
    if (!record) {
      if (!initial && before.status !== 'clear') this.#report = { ...before, status: 'journalMissing' };
      return;
    }
    const components = record.entries.map(entry => entry.id);
    this.#report = { status: 'recovering', components };
    try { await this.#actions.recover(record); }
    catch {
      this.markFailed(components);
      return;
    }
    for (const component of components) await this.#actions.recovered(component, restart);
    this.#report = { status: 'clear', components: [] };
  }
}

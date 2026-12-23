import type { CleanupResult } from './install-cleanup.mts';
import type { Incidents } from './incidents.mts';

export interface VersionCleanupServices {
  incidents: Pick<Incidents, 'failed' | 'succeeded'>;
  /** True while maintenance runs or the supervisor is closing. */
  busy(): boolean;
  clean(failed: (error: unknown) => void): Promise<CleanupResult>;
  removed(): Promise<unknown>;
}

// Let an update that restarted this supervisor finish and close its windows first.
const settleTime = 20_000;
const retryTime = 300_000;

/**
 * Removes replaced versions when this Platform starts and after a change of the installed versions.
 * Only what an open program kept in place is tried again later.
 */
export class VersionCleanup {
  readonly #services: VersionCleanupServices;
  #running = false;
  #due = true;
  #next = Date.now() + settleTime;

  constructor(services: VersionCleanupServices) {
    this.#services = services;
  }

  request(): void {
    this.#due = true;
    this.#next = Math.max(this.#next, Date.now() + settleTime);
  }

  async tick(): Promise<void> {
    const { incidents, busy, clean, removed } = this.#services;
    if (!this.#due || this.#running || this.#next > Date.now() || busy()) return;
    this.#running = true;
    this.#due = false;
    let pending = 0;
    let failure: unknown;
    try {
      const result = await clean(error => {
        failure ??= error;
      });
      pending = result.pending;
      if (result.removed) await removed();
    } catch (error) {
      failure ??= error;
      pending = 1;
    } finally {
      this.#running = false;
      if (failure !== undefined) incidents.failed('system', 'install-cleanup', failure);
      else incidents.succeeded('system', 'install-cleanup', 0);
      if (pending) {
        this.#due = true;
        this.#next = Math.max(this.#next, Date.now() + retryTime);
      }
    }
  }
}

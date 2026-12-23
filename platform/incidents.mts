// Failures that the supervisor contains and carries on from. The event journal keeps 150 entries
// and most of this work repeats every few seconds, so a failure is reported once when it begins and
// once when it is over: the repetitions must not push the other events out of the journal.

interface Incident {
  since: number;
  last: number;
  reported: boolean;
}

const quietPeriod = 60_000;
// Failures further apart than this, with nothing in between, are not one continuous failure.
const longestPause = 180_000;

export class Incidents {
  readonly #began: (id: string, action: string, error: unknown) => void;
  readonly #ended: (id: string, action: string) => void;
  readonly #clock: () => number;
  readonly #open = new Map<string, Incident>();

  constructor(
    began: (id: string, action: string, error: unknown) => void,
    ended: (id: string, action: string) => void,
    clock: () => number = () => performance.now(),
  ) {
    this.#began = began;
    this.#ended = ended;
    this.#clock = clock;
  }

  /** `patience` is how long a failure that usually passes by itself may last before it is reported. */
  failed(id: string, action: string, error: unknown, patience = 0): void {
    const now = this.#clock();
    const key = id + '/' + action;
    let incident = this.#open.get(key);
    if (!incident || (!incident.reported && now - incident.last > longestPause)) {
      incident = { since: now, last: now, reported: false };
      this.#open.set(key, incident);
    }
    incident.last = now;
    if (incident.reported || now - incident.since < patience) return;
    incident.reported = true;
    this.#began(id, action, error);
  }

  /** `quiet` is how long after the last failure a success is believed. Zero suits rare work. */
  succeeded(id: string, action: string, quiet = quietPeriod): void {
    const key = id + '/' + action;
    const incident = this.#open.get(key);
    if (!incident || (incident.reported && this.#clock() - incident.last < quiet)) return;
    this.#open.delete(key);
    if (incident.reported) this.#ended(id, action);
  }

  /** Never rejects. The answer is whether the task succeeded. */
  async watch(id: string, action: string, task: () => unknown, patience = 0): Promise<boolean> {
    try {
      await task();
    } catch (error) {
      this.failed(id, action, error, patience);
      return false;
    }
    this.succeeded(id, action);
    return true;
  }
}

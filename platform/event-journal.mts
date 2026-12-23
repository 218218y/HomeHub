import { setTimeout as delay } from 'node:timers/promises';

interface EventEntry {
  date: string;
  id: string;
  action: string;
  outcome: string;
}

interface EventStorage {
  read(): Promise<unknown>;
  write(entries: readonly EventEntry[]): Promise<void>;
}

function isEntry(value: unknown): value is EventEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'date' in value &&
    typeof value.date === 'string' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'action' in value &&
    typeof value.action === 'string' &&
    'outcome' in value &&
    typeof value.outcome === 'string'
  );
}

const limit = 150;

export class EventJournal {
  readonly #storage: EventStorage;
  #pending: EventEntry[] = [];
  #last: EventEntry[] = [];
  #attempt: Promise<void> | undefined;
  #unavailable = false;
  #nextAttempt = 0;
  #discarded = 0;

  constructor(storage: EventStorage) {
    this.#storage = storage;
  }

  get report() {
    return {
      status: this.#unavailable ? 'journalUnavailable' : 'ready',
      pending: this.#pending.length,
      discarded: this.#discarded,
    };
  }

  async #read(): Promise<EventEntry[]> {
    const data = await this.#storage.read();
    if (!Array.isArray(data) || !data.every(isEntry)) throw new Error('Invalid event journal');
    return data.slice(-limit);
  }

  record(id: string, action: string, outcome: string): Promise<void> {
    this.#pending.push({ date: new Date().toISOString(), id, action, outcome });
    if (this.#pending.length > limit) {
      this.#pending.shift();
      this.#discarded++;
    }
    return this.flush();
  }

  flush(now = Date.now()): Promise<void> {
    if (this.#attempt) return this.#attempt;
    if ((!this.#pending.length && !this.#unavailable) || now < this.#nextAttempt) return Promise.resolve();
    this.#attempt = this.#save().finally(() => {
      this.#attempt = undefined;
    });
    return this.#attempt;
  }

  async drain(timeout = 4000): Promise<number> {
    if (!this.#pending.length) return 0;
    const wait = new AbortController();
    const timedOut = delay(timeout, undefined, { signal: wait.signal }).then(
      () => wait.abort(),
      () => {},
    );
    try {
      while (this.#pending.length && !wait.signal.aborted) {
        await Promise.race([this.flush(Infinity), timedOut]);
        if (this.#pending.length) await delay(100, undefined, { signal: wait.signal }).catch(() => {});
      }
      return this.#pending.length;
    } finally {
      wait.abort();
    }
  }

  async #save() {
    try {
      const existing = await this.#read();
      const batch = [...this.#pending];
      const next = [...existing, ...batch].slice(-limit);
      if (batch.length) await this.#storage.write(next);
      const seen = new Set(batch);
      this.#pending = this.#pending.filter(entry => !seen.has(entry));
      this.#last = next;
      this.#unavailable = false;
      this.#nextAttempt = 0;
    } catch {
      this.#unavailable = true;
      this.#nextAttempt = Date.now() + 5000;
    }
  }

  async entries(): Promise<readonly EventEntry[]> {
    await this.#attempt;
    try {
      this.#last = await this.#read();
    } catch {
      this.#unavailable = true;
    }
    return [...this.#last, ...this.#pending].slice(-limit);
  }
}

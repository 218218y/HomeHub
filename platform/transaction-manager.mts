import { isVersionPointer, sameVersion } from './component-state.mts';
import type { VersionPointer } from './component-state.mts';

interface TransitionRecord {
  from: VersionPointer | null;
  candidate: VersionPointer;
  at: string;
}

type RecoveryState = 'journalUnavailable' | 'pointerMismatch' | 'cleanupPending';
type TransitionOutcome = 'commitRecovered' | 'previousStateKept';

interface TransitionStorage {
  read(id: string): Promise<unknown>;
  active(id: string): Promise<VersionPointer | null>;
  write(id: string, record: TransitionRecord): Promise<void>;
  remove(id: string): Promise<void>;
  report(id: string, outcome: TransitionOutcome): Promise<void>;
}

function isTransition(value: unknown): value is TransitionRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'from' in value &&
    (value.from === null || isVersionPointer(value.from)) &&
    'candidate' in value &&
    isVersionPointer(value.candidate) &&
    'at' in value &&
    typeof value.at === 'string' &&
    Number.isFinite(Date.parse(value.at))
  );
}

export class TransactionManager {
  readonly #storage: TransitionStorage;
  readonly #issues = new Map<string, RecoveryState>();

  constructor(storage: TransitionStorage) {
    this.#storage = storage;
  }

  get report() {
    return [...this.#issues].map(([id, status]) => ({ id, status }));
  }
  issue(id: string): RecoveryState | undefined {
    return this.#issues.get(id);
  }
  blocksRuntime(id: string): boolean {
    const issue = this.issue(id);
    return issue === 'journalUnavailable' || issue === 'pointerMismatch';
  }

  async begin(id: string, from: VersionPointer | null, candidate: VersionPointer): Promise<void> {
    const issue = await this.check(id);
    if (issue)
      throw Object.assign(new Error('Version transaction recovery is required for this component.'), { expose: true });
    await this.#storage.write(id, { from, candidate, at: new Date().toISOString() });
  }

  async finish(id: string): Promise<boolean> {
    try {
      await this.#storage.remove(id);
    } catch {
      this.#issues.set(id, 'cleanupPending');
      return false;
    }
    this.#issues.delete(id);
    return true;
  }

  // The atomic active pointer decides whether the candidate was committed.
  // Called under the component reservation or before the supervisor accepts work.
  async check(id: string): Promise<RecoveryState | undefined> {
    let outcome: TransitionOutcome;
    try {
      const record = await this.#storage.read(id);
      if (record === null) {
        if (this.blocksRuntime(id)) await this.#storage.active(id);
        this.#issues.delete(id);
        return;
      }
      if (!isTransition(record)) throw new Error('Invalid version transaction');
      const active = await this.#storage.active(id);
      if (sameVersion(active, record.candidate)) outcome = 'commitRecovered';
      else if (sameVersion(active, record.from)) outcome = 'previousStateKept';
      else {
        this.#issues.set(id, 'pointerMismatch');
        return 'pointerMismatch';
      }
    } catch {
      this.#issues.set(id, 'journalUnavailable');
      return 'journalUnavailable';
    }
    if (!(await this.finish(id))) return 'cleanupPending';
    await this.#storage.report(id, outcome).catch(() => {});
  }
}

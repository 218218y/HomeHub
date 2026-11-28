export interface VersionPointer {
  buildId: string;
  generation: string;
}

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

const key = /^[a-f0-9]{32}$/;
function isPointer(value: unknown): value is VersionPointer {
  return typeof value === 'object' && value !== null &&
    'buildId' in value && typeof value.buildId === 'string' && key.test(value.buildId) &&
    'generation' in value && typeof value.generation === 'string' && key.test(value.generation);
}

function isTransition(value: unknown): value is TransitionRecord {
  return typeof value === 'object' && value !== null &&
    'from' in value && (value.from === null || isPointer(value.from)) &&
    'candidate' in value && isPointer(value.candidate) && 'at' in value &&
    typeof value.at === 'string' && Number.isFinite(Date.parse(value.at));
}

function same(left: VersionPointer | null, right: VersionPointer | null): boolean {
  return left?.buildId === right?.buildId && left?.generation === right?.generation;
}

export class TransactionManager {
  readonly #storage: TransitionStorage;
  readonly #issues = new Map<string, RecoveryState>();

  constructor(storage: TransitionStorage) { this.#storage = storage; }

  get report() { return [...this.#issues].map(([id, status]) => ({ id, status })); }
  issue(id: string): RecoveryState | undefined { return this.#issues.get(id); }
  blocksRuntime(id: string): boolean {
    const issue = this.issue(id);
    return issue === 'journalUnavailable' || issue === 'pointerMismatch';
  }

  async begin(id: string, from: VersionPointer | null, candidate: VersionPointer): Promise<void> {
    const issue = await this.check(id);
    if (issue) throw Object.assign(new Error('Version transaction recovery is required for this component.'), { expose: true });
    await this.#storage.write(id, { from, candidate, at: new Date().toISOString() });
  }

  async finish(id: string): Promise<boolean> {
    try { await this.#storage.remove(id); }
    catch { this.#issues.set(id, 'cleanupPending'); return false; }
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
      if (same(active, record.candidate)) outcome = 'commitRecovered';
      else if (same(active, record.from)) outcome = 'previousStateKept';
      else {
        this.#issues.set(id, 'pointerMismatch');
        return 'pointerMismatch';
      }
    } catch {
      this.#issues.set(id, 'journalUnavailable');
      return 'journalUnavailable';
    }
    if (!await this.finish(id)) return 'cleanupPending';
    await this.#storage.report(id, outcome).catch(() => {});
  }
}

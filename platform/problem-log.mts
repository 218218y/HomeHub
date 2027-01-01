import type { Activity, Source } from './activity-log.mts';
import { isProblem, type Problem, type Problems, type ProblemStep } from './home-problems.mts';

// The one list of what went wrong, for a person and not for a program. Three kinds of reporters write to it: the
// watch over the schedules, the conditions of this computer, and the activity log with the faults that were contained.
// The activity log keeps every line; here the same problem is one entry that counts.

interface Storage {
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
}
export interface Condition {
  key: string;
  code: string;
  app: string;
  amount?: number;
  /** How long it has to last before anybody is told. */
  patience: number;
}
/** What became of one occurrence. Without a code it went well. */
export interface Occurrence {
  key: string;
  app: string;
  title: string;
  at: number;
  code: string | null;
  steps: ProblemStep[];
  /** Only what this computer saw. It is told at once, and never replaces what is already known. */
  hint?: boolean;
}
type Saved = { since: number; mark: number; problems: Problem[] };

const day = 86_400_000;
const keep = 30 * day;
const limit = 200;
/** What ended and began again within this time is the same trouble, and whoever read of it knows. */
const relapse = 3_600_000;
/** Faults may come in a stream, so their counts are written together. */
const gather = 60_000;
/** A restart of an application ends the requests that were open. */
const ordinary = new Set(['aborted', 'recovered']);

export class ProblemLog {
  readonly #storage: Storage;
  readonly #clock: () => number;
  readonly #items = new Map<string, Problem>();
  readonly #waiting = new Map<string, number>();
  /** What happened before this computer began to keep the list is no news. */
  #since: number;
  #mark = 0;
  #changed: 'no' | 'later' | 'now' = 'no';
  #saved = -Infinity;
  #saving: Promise<void> | undefined;

  constructor(storage: Storage, clock: () => number = Date.now) {
    this.#storage = storage;
    this.#clock = clock;
    this.#since = clock();
  }

  /** A list that cannot be read begins anew, and the error tells of it. */
  async load(): Promise<void> {
    const value = (await this.#storage.read()) as Partial<Saved> | null;
    if (value === null) return void (this.#changed = 'now');
    if (!Number.isFinite(value.since) || !Number.isFinite(value.mark) || !Array.isArray(value.problems)) {
      this.#changed = 'now';
      throw new Error('Invalid problem list');
    }
    this.#since = value.since!;
    this.#mark = value.mark!;
    for (const problem of value.problems.filter(isProblem)) this.#items.set(problem.key, problem);
  }

  /** Every occurrence of a schedule may be told here again and again. Only what is new changes the list. */
  happened({ key, app, title, at, code, steps, hint }: Occurrence): void {
    const now = this.#clock();
    if (at < this.#since || at < now - keep || at > now + day) return;
    const old = this.#items.get(key);
    if (hint && old && at <= old.last) return;
    if (code === null) {
      if (!old?.open || at <= old.last) return;
      this.#put({ ...old, open: false });
      return;
    }
    if (old && at < old.last) return;
    if (old?.last === at && old.code === code && JSON.stringify(old.steps) === JSON.stringify(steps)) return;
    const again = old?.last === at ? 0 : 1;
    this.#put({
      ...{ key, kind: 'schedule', app, title, steps, code, last: at },
      ...{ first: old?.first ?? at, count: (old?.count ?? 0) + again },
      // The outcome of an occurrence that was already read may still become more exact.
      ...(again || !old
        ? { open: true, seen: false, mark: ++this.#mark }
        : { open: old.open, seen: old.seen, mark: old.mark }),
    });
  }

  /** All that is not in order at this moment. What is missing from the list is over. */
  conditions(list: readonly Condition[]): void {
    const now = this.#clock();
    const present = new Set(list.map(({ key }) => key));
    for (const key of this.#waiting.keys()) if (!present.has(key)) this.#waiting.delete(key);
    for (const item of this.#items.values())
      if (item.kind === 'condition' && item.open && !present.has(item.key))
        this.#put({ ...item, open: false, last: now });
    for (const { key, code, app, amount, patience } of list) {
      const old = this.#items.get(key);
      const base = { key, kind: 'condition' as const, code, app, title: '', steps: [], ...(amount && { amount }) };
      if (old?.open) {
        if (old.code !== code) this.#put({ ...old, ...base, last: now });
        else Object.assign(old, { last: now, ...(amount && { amount }) });
        continue;
      }
      const since = this.#waiting.get(key) ?? now;
      this.#waiting.set(key, since);
      if (now - since < patience) continue;
      this.#waiting.delete(key);
      const known = old !== undefined && since - old.last < relapse;
      this.#put({
        ...{ ...base, first: known ? old.first : since, last: now, count: (old?.count ?? 0) + 1, open: true },
        ...(known ? { seen: old.seen, mark: old.mark } : { seen: false, mark: ++this.#mark }),
      });
    }
  }

  /** A line of the activity log. Only errors are kept, each kind of them once. */
  fault(app: Source, { level, action, code }: Activity): void {
    if (level !== 'error' || ordinary.has(code)) return;
    // The gateway repeats what the application itself reports.
    if (app === 'gateway' && action.includes(' /apps/') && code.startsWith('http')) return;
    const now = this.#clock();
    const key = ['fault', app, action, code].join(' ');
    const old = this.#items.get(key);
    const entry = { key, kind: 'fault' as const, app, title: action, code, steps: [], open: false, seen: true };
    this.#put({ ...entry, first: old?.first ?? now, last: now, count: (old?.count ?? 0) + 1, mark: 0 }, 'later');
  }

  view(): Problems {
    const problems = [...this.#items.values()].sort((a, b) => b.last - a.last);
    return { apiVersion: 1, now: this.#clock(), mark: this.#mark, problems };
  }

  /** Somebody read the list as it was at this mark. */
  seen(mark: number): Problems {
    for (const item of this.#items.values()) if (!item.seen && item.mark <= mark) this.#put({ ...item, seen: true });
    return this.view();
  }

  #put(problem: Problem, when: 'now' | 'later' = 'now') {
    this.#items.set(problem.key, problem);
    if (this.#changed !== 'now') this.#changed = when;
    if (this.#items.size > limit) this.#trim();
  }

  #trim() {
    const old = this.#clock() - keep;
    const order = [...this.#items.values()].sort(
      (a, b) => Number(a.kind === 'fault') - Number(b.kind === 'fault') || b.last - a.last,
    );
    for (const [index, { key, kind, last, open }] of order.entries())
      if (index >= limit || (last < old && !(kind === 'condition' && open))) this.#items.delete(key);
  }

  /** Writes what changed, with every turn of the supervisor. A list that was not written is tried again. */
  flush(all = false): Promise<void> {
    if (this.#saving) return this.#saving;
    const now = performance.now();
    if (this.#changed === 'no' || (this.#changed === 'later' && !all && now - this.#saved < gather))
      return Promise.resolve();
    this.#trim();
    const before = this.#changed;
    this.#changed = 'no';
    this.#saved = now;
    const value: Saved = { since: this.#since, mark: this.#mark, problems: [...this.#items.values()] };
    this.#saving = this.#storage
      .write(value)
      .catch(error => {
        this.#changed = before;
        throw error;
      })
      .finally(() => (this.#saving = undefined));
    return this.#saving;
  }
}

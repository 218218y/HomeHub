// Decides when a replica needs to read the cloud. The cloud publishes one cheap digest per scope
// ("heads"); a replica reads only when its digest changed, when this computer changed something
// locally, or on a slow safety interval. Without trustworthy heads the scopes are polled at a steady
// pace. A scope whose read fails backs off, so a struggling project is never met with more requests.
//
// Two different questions are answered here. due(): should the cloud be read now? current(): is the
// copy this computer already holds proven to be the latest one? Only current() may be used to tell
// an application that its data is up to date.

export const scopes = [
  'catalog',
  'climate',
  'lighting',
  'climate-timers',
  'camera',
  'dreame-default',
  'dreame-cleaning',
  'dreame-alias',
  'dreame-shortcuts',
  'aircare',
  'switcher-log',
  'rules',
  'dreame-run',
] as const;
export type Scope = (typeof scopes)[number];
export type Heads = Record<Scope, string>;

export const isScope = (value: unknown): value is Scope =>
  typeof value === 'string' && (scopes as readonly string[]).includes(value);

export function parseHeads(value: unknown): Heads | null {
  if (!value || typeof value !== 'object') return null;
  const heads: Partial<Heads> = {};
  for (const scope of scopes) {
    const head = (value as Record<string, unknown>)[scope];
    if (typeof head !== 'string' || head.length > 128) return null;
    heads[scope] = head;
  }
  return heads as Heads;
}

// The heads are digests of the data itself, so while they are trusted a read without a change is only a
// guard against a mistake here.
export const readSafety = 2 * 60 * 60_000;

export class SyncGate {
  #heads: Heads | null = null;
  #trustedUntil = -Infinity;
  #dirty = new Set<string>();
  #ran = new Map<string, number>();
  #local = new Map<string, string>();
  #failures = new Map<string, { count: number; until: number }>();
  #pace = 5_000;
  #wake: (() => void) | null = null;
  #outcome: ((scope: Scope, error?: unknown) => void) | null = null;

  // How often each scope is read while there are no trustworthy heads.
  setPace(milliseconds: number) {
    this.#pace = milliseconds;
  }
  onWake(wake: (() => void) | null) {
    this.#wake = wake;
  }
  // Every read of a scope ends here, so this is the one place that reports a failed one.
  onOutcome(outcome: ((scope: Scope, error?: unknown) => void) | null) {
    this.#outcome = outcome;
  }

  get known() {
    return this.#heads !== null && performance.now() < this.#trustedUntil;
  }

  // For the given time the heads are evidence that nothing changed.
  observe(heads: Heads, trust: number) {
    const changed: Scope[] = [];
    if (this.#heads)
      for (const scope of scopes)
        if (this.#heads[scope] !== heads[scope]) {
          changed.push(scope);
          this.#dirty.add(scope);
        }
    this.#heads = heads;
    this.#trustedUntil = performance.now() + trust;
    if (changed.length) this.#wake?.();
    return changed;
  }

  // What stood behind the trust is gone: it ends at this moment (by performance.now) if not sooner.
  doubt(moment: number) {
    this.#trustedUntil = Math.min(this.#trustedUntil, moment);
  }

  // The cloud could not be asked: nothing is known to be unchanged any more.
  forget() {
    this.#heads = null;
    this.#trustedUntil = -Infinity;
  }

  ring(scope: Scope) {
    this.touch(scope);
    this.#wake?.();
  }
  // New evidence that a read is worthwhile ends any waiting after a failure.
  touch(scope: Scope) {
    this.#dirty.add(scope);
    const failure = this.#failures.get(scope);
    if (failure) failure.until = 0;
  }

  // A local change (a stat fingerprint of the files a replica pushes) makes the scope due at once.
  local(scope: Scope, fingerprint: string) {
    const before = this.#local.get(scope);
    this.#local.set(scope, fingerprint);
    if (before !== undefined && before !== fingerprint) this.touch(scope);
  }

  due(scope: Scope, safety = readSafety) {
    const now = performance.now();
    if (now < (this.#failures.get(scope)?.until ?? 0)) return false;
    if (this.#dirty.has(scope)) return true;
    const ran = this.#ran.get(scope);
    return ran === undefined || now - ran >= (this.known ? safety : this.#pace);
  }

  // The last read is proven current: the heads are trusted, nothing has moved since it started and
  // it did not fail.
  current(scope: Scope, safety = Infinity) {
    const ran = this.#ran.get(scope);
    return this.known && !this.#dirty.has(scope) && ran !== undefined && performance.now() - ran < safety;
  }

  // Marked when a read starts, so a change that lands while it runs stays dirty for the next one.
  started(scope: Scope) {
    this.#dirty.delete(scope);
    this.#ran.set(scope, performance.now());
  }
  succeeded(scope: Scope) {
    this.#failures.delete(scope);
    this.#outcome?.(scope);
  }
  failed(scope: Scope, error: unknown) {
    this.#dirty.add(scope);
    const count = (this.#failures.get(scope)?.count ?? 0) + 1;
    this.#failures.set(scope, {
      count,
      until: performance.now() + Math.min(60_000, 2_500 * 2 ** Math.min(count - 1, 5)),
    });
    this.#outcome?.(scope, error ?? new Error('Unknown cloud read failure'));
  }

  // One read of a scope. A replica that could not finish its work in one pass answers false.
  async read<T>(scope: Scope, task: () => Promise<T>): Promise<T> {
    this.started(scope);
    try {
      const result = await task();
      this.succeeded(scope);
      if (result === false) this.touch(scope);
      return result;
    } catch (error) {
      this.failed(scope, error);
      throw error;
    }
  }
}

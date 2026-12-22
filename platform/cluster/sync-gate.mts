// Decides when a replica needs to read the cloud. The cloud publishes one cheap digest per scope
// ("heads"); a replica reads only when its digest changed, when this computer changed something
// locally, or on a slow safety interval. Without trustworthy heads every scope is always due, which
// is exactly the old polling behaviour, so a missing or failing heads call can only cost requests,
// never freshness.

export const scopes = ['catalog', 'climate', 'lighting', 'camera', 'dreame-default', 'dreame-cleaning',
  'dreame-alias', 'dreame-shortcuts', 'aircare', 'dreame-run'] as const;
export type Scope = typeof scopes[number];
export type Heads = Record<Scope, string>;

export const isScope = (value: unknown): value is Scope => typeof value === 'string' && (scopes as readonly string[]).includes(value);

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

export class SyncGate {
  #heads: Heads | null = null;
  #seen = -Infinity;
  #trust = 0;
  #dirty = new Set<string>();
  #ran = new Map<string, number>();
  #local = new Map<string, string>();
  #wake: (() => void) | null = null;

  // Heads older than this are not evidence that nothing changed.
  setTrust(milliseconds: number) { this.#trust = milliseconds; }
  onWake(wake: (() => void) | null) { this.#wake = wake; }

  get known() { return this.#heads !== null && performance.now() - this.#seen < this.#trust; }
  get age() { return performance.now() - this.#seen; }

  observe(heads: Heads) {
    const changed: Scope[] = [];
    if (this.#heads) for (const scope of scopes) if (this.#heads[scope] !== heads[scope]) { changed.push(scope); this.#dirty.add(scope); }
    this.#heads = heads;
    this.#seen = performance.now();
    if (changed.length) this.#wake?.();
    return changed;
  }

  // The cloud could not be asked: nothing is known to be unchanged any more.
  forget() { this.#heads = null; this.#seen = -Infinity; }

  ring(scope: Scope) { this.#dirty.add(scope); this.#wake?.(); }
  touch(scope: Scope) { this.#dirty.add(scope); }

  // A local change (a stat fingerprint of the files a replica pushes) makes the scope due at once.
  local(scope: Scope, fingerprint: string) {
    const before = this.#local.get(scope);
    this.#local.set(scope, fingerprint);
    if (before !== undefined && before !== fingerprint) this.#dirty.add(scope);
  }

  due(scope: Scope, safety = 300_000) {
    if (!this.known || this.#dirty.has(scope)) return true;
    const ran = this.#ran.get(scope);
    return ran === undefined || performance.now() - ran >= safety;
  }

  // Marked when a read starts, so a change that lands while it runs stays dirty for the next one.
  started(scope: Scope) { this.#dirty.delete(scope); this.#ran.set(scope, performance.now()); }
  failed(scope: Scope) { this.#dirty.add(scope); }
}

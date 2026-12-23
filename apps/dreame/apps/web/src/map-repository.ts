import type { MapData } from '../../../packages/api-contracts/index.ts';

export type MapRequest = Readonly<{ device: string; id: string; revision: string }>;
type LoadMap = (request: MapRequest, signal: AbortSignal) => Promise<MapData & { deviceId: string; revision: string }>;
type Entry = MapRequest & { map: MapData };
type Job = {
  request: MapRequest;
  users: number;
  failures: number;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
};
type State = { entries: ReadonlyMap<string, Entry>; errors: ReadonlySet<string>; generation: number };
const keyOf = ({ device, id, revision }: MapRequest) => JSON.stringify([device, id, revision]);
const cacheLimit = 12;

// One repository per application, shared by dashboard and manual-drive views.
// A cached previous revision is presentation-only, never command authority.
export class MapRepository {
  private state: State = { entries: new Map(), errors: new Set(), generation: 0 };
  private readonly jobs = new Map<string, Job>();
  private readonly listeners = new Set<() => void>();
  private readonly load: LoadMap;
  constructor(load: LoadMap) {
    this.load = load;
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(state: State) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  watch(request: MapRequest) {
    const key = keyOf(request);
    let job = this.jobs.get(key);
    if (!job) {
      job = { request: { ...request }, users: 0, failures: 0 };
      this.jobs.set(key, job);
    }
    job.users++;
    if (!this.state.entries.has(key) && !job.controller && job.timer === undefined) void this.attempt(key, job);
    const owner = job;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.jobs.get(key) !== owner || --owner.users > 0) return;
      this.jobs.delete(key);
      this.cancel(owner);
      this.setError(key, false);
      this.trim();
    };
  }

  retry(request: MapRequest) {
    const key = keyOf(request);
    const job = this.jobs.get(key);
    if (!job || this.state.entries.has(key)) return;
    this.cancel(job);
    job.failures = 0;
    this.setError(key, false);
    void this.attempt(key, job);
  }

  clear() {
    // Remove ownership before aborting, so even a transport that resolves after
    // cancellation cannot republish a map from a disconnected account.
    const jobs = [...this.jobs.values()];
    this.jobs.clear();
    for (const job of jobs) this.cancel(job);
    this.publish({ entries: new Map(), errors: new Set(), generation: this.state.generation + 1 });
  }

  private cancel(job: Job) {
    job.controller?.abort();
    job.controller = undefined;
    clearTimeout(job.timer);
    job.timer = undefined;
  }

  private setError(key: string, failed: boolean) {
    if (this.state.errors.has(key) === failed) return;
    const errors = new Set(this.state.errors);
    if (failed) errors.add(key);
    else errors.delete(key);
    this.publish({ ...this.state, errors });
  }

  private prune(entries: Map<string, Entry>) {
    // Active views are pinned; only inactive entries may be evicted.
    for (const key of entries.keys()) {
      if (entries.size <= cacheLimit) break;
      if (!this.jobs.has(key)) entries.delete(key);
    }
  }

  private trim() {
    if (this.state.entries.size <= cacheLimit) return;
    const entries = new Map(this.state.entries);
    this.prune(entries);
    if (entries.size !== this.state.entries.size) this.publish({ ...this.state, entries });
  }

  private async attempt(key: string, job: Job) {
    if (this.jobs.get(key) !== job || job.controller || job.timer !== undefined) return;
    const controller = new AbortController();
    job.controller = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    const owns = () => this.jobs.get(key) === job && job.controller === controller && !controller.signal.aborted;
    try {
      const map = await this.load(job.request, signal);
      if (!owns()) return;
      signal.throwIfAborted();
      const { device, id, revision } = job.request;
      if (map.deviceId !== device || map.id !== id || map.revision !== revision)
        throw new Error('map identity mismatch');
      const entries = new Map(this.state.entries);
      entries.delete(key);
      entries.set(key, { ...job.request, map });
      this.prune(entries);
      const errors = new Set(this.state.errors);
      errors.delete(key);
      this.publish({ ...this.state, entries, errors });
    } catch {
      if (!owns()) return;
      this.setError(key, true);
      // A synchronous listener may release or retry this job during publication.
      if (!owns()) return;
      job.timer = setTimeout(
        () => {
          job.timer = undefined;
          void this.attempt(key, job);
        },
        Math.min(30_000, 2000 * 2 ** Math.min(job.failures++, 4)),
      );
    } finally {
      if (job.controller === controller) job.controller = undefined;
    }
  }
}

export function mapResource(state: State, device: string | undefined, id: string, revision: string) {
  if (!device || !id) return { map: undefined, current: false, error: false };
  const key = keyOf({ device, id, revision });
  const exact = state.entries.get(key);
  let map = exact?.map;
  if (!map) {
    for (const entry of state.entries.values()) {
      if (entry.device === device && entry.id === id) map = entry.map;
    }
  }
  return { map, current: exact !== undefined, error: state.errors.has(key) };
}

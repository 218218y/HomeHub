import { createHash } from 'node:crypto';
import { recordingCatalog } from './recording-catalog.mts';
import { recordingCatalogDisk } from './recording-catalog-disk.mts';
import { recordingCatalogRefresh } from './recording-catalog-refresh.mts';
import { DeviceError } from './device-protocol.mts';

export interface CatalogIdentity {
  did: string;
  model: string;
  lens: string;
  xiaomiAccount?: string;
  xiaomiRecord?: string;
}

type Index = NonNullable<ReturnType<ReturnType<typeof recordingCatalog>['get']>>;
type Status = 'fresh' | 'refreshed' | 'deferred';

// Keep the existing persisted key stable across upgrades; never use IP or name.
export function recordingIndexKey(target: CatalogIdentity, revision: string | undefined) {
  return createHash('sha256')
    .update(
      JSON.stringify([revision, target.did, target.model, target.lens, target.xiaomiAccount, target.xiaomiRecord]),
    )
    .digest('hex');
}

// Own memory, persisted fallback, refresh bookkeeping and publication together.
// Physical camera ownership remains in the device coordinator, not this store.
export function createRecordingCatalogService(location: URL, now = Date.now) {
  const indexes = recordingCatalog({ now });
  const disk = recordingCatalogDisk(location, now);
  const refreshes = recordingCatalogRefresh<Index>({ now, activeCapacity: 12 });
  let closed = false;
  let closing: Promise<void> | undefined;

  async function current(key: string) {
    const memory = indexes.get(key);
    if (memory && !memory.partial) return memory;
    const saved = await disk.get(key);
    // A native result may have been published during the disk read.
    const latest = indexes.get(key);
    if (latest && (!saved || !latest.partial || (saved.partial && latest.verifiedAt >= saved.verifiedAt)))
      return latest;
    return saved;
  }

  function publish(key: string, input: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    if (closed) throw new DeviceError('cameraUnavailable', 503);
    const value = indexes.replace(key, input);
    void disk.remember(key, value);
    return value;
  }

  function attempt(key: string, index: Index | undefined, status: Status, nextAt: number) {
    return {
      status,
      checkedAt: index ? new Date(index.verifiedAt).toISOString() : null,
      nextAllowedAt: new Date(nextAt).toISOString(),
      retryInMs: Math.max(0, nextAt - now()),
      lastRefresh: refreshes.state(key).lastRefresh,
    };
  }

  function proactive(key: string, index: Index | undefined, interval: number) {
    const time = now();
    const state = refreshes.state(key);
    const retry = Date.parse(state.retryAt ?? '');
    if (retry > time) return attempt(key, index, 'deferred', retry);
    const expires = (index?.verifiedAt ?? 0) + interval;
    if (
      index &&
      !index.partial &&
      (!index.stale || state.lastRefresh === 'complete') &&
      state.lastRefresh !== 'failed' &&
      expires > time
    ) {
      return attempt(key, index, 'fresh', expires);
    }
  }

  function afterRefresh(key: string, index: Index, interval: number) {
    const state = refreshes.state(key);
    const retry = Date.parse(state.retryAt ?? '');
    // A partial refresh can retain a previously complete index. Do not claim
    // that its verification time advanced, or delay retry by the full interval.
    if (index.stale || state.lastRefresh === 'partial' || state.lastRefresh === 'failed') {
      return attempt(
        key,
        index,
        index.stale || state.lastRefresh === 'failed' ? 'deferred' : 'refreshed',
        Math.max(now() + 1000, Number.isFinite(retry) ? retry : now() + 15000),
      );
    }
    return attempt(key, index, 'refreshed', now() + interval);
  }

  function close() {
    if (!closing) {
      closed = true;
      closing = (async () => {
        await refreshes.close();
        await disk.drain();
        indexes.clear();
      })();
    }
    return closing;
  }

  return {
    get: indexes.get,
    touch: indexes.touch,
    stale: indexes.stale,
    async forget(keys: readonly string[]) {
      for (const key of keys) indexes.forget(key);
      await disk.forget(keys);
    },
    needsRefresh: indexes.needsRefresh,
    current,
    publish,
    refresh: refreshes.refresh,
    state: refreshes.state,
    attempt,
    proactive,
    afterRefresh,
    close,
  };
}

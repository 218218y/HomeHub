// The lists that are read ahead of time, one camera at a time: beside a live picture, or while nobody watches.
import type { archiveQueue } from './archive-queue.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import type { IdleCamera } from './idle-camera.mts';
import type { idleCatalog } from './idle-catalog.mts';
import type { RecordingIndex } from './recording-catalog.mts';
import { recordingIndexKey, type createRecordingCatalogService } from './recording-catalog-service.mts';
import type { RecordingListReader } from './recording-list-reader.mts';

type Sources = Inventory['sources'];
interface CatalogRefreshOptions {
  /** Without a set, every camera with recordings. */
  allowed: Set<string> | undefined;
  archives: ReturnType<typeof archiveQueue>;
  catalogs: ReturnType<typeof createRecordingCatalogService>;
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  idle: IdleCamera;
  lists: RecordingListReader;
}

export function createCatalogRefresh({
  allowed,
  archives,
  catalogs,
  idleReads,
  backgroundRecovery,
  idle,
  lists,
}: CatalogRefreshOptions) {
  // The list stays useful after the page that asked for it was closed, so only this service ends a read.
  const service = new AbortController().signal;

  function catalogWarmupAllowed(target: CameraTarget, id: string) {
    return (allowed?.has(id) ?? true) && target.recordings && !target.missing;
  }

  async function warmCatalog(
    target: CameraTarget,
    id: string,
    configured: Sources,
    revision: string | undefined,
    signal: AbortSignal,
  ) {
    if (!catalogWarmupAllowed(target, id) || !revision) throw new DeviceError('unsupported', 404);
    const key = recordingIndexKey(target, revision);
    const interval = 300000;
    const current = await catalogs.current(key);
    const skip = catalogs.proactive(key, current, interval);
    if (skip?.status === 'fresh') return skip;
    const retryAt = backgroundRecovery.retryAt(target);
    if (retryAt)
      return {
        ...catalogs.attempt(key, current, 'deferred', Math.max(retryAt, Date.parse(skip?.nextAllowedAt ?? '') || 0)),
        reason: 'connectionCooldown',
      };
    if (skip) return skip;
    const defer = () => catalogs.attempt(key, catalogs.get(key) ?? current, 'deferred', Date.now() + 15000);
    const free = () =>
      !archives.has(target.group) &&
      !lists.obstacle(target) &&
      !backgroundRecovery.retryAt(target) &&
      !catalogs.state(key).refreshing;
    if (!free()) return defer();
    let result: RecordingIndex | undefined;
    const readAhead = async (idleSignal: AbortSignal) => {
      if (!(await idle.current({ target, configured, revision })) || idleSignal.aborted || !free()) return;
      result = await catalogs.refresh(key, service, {
        cancelWhenUnobserved: false,
        async read(jobSignal) {
          const readSignal = AbortSignal.any([idleSignal, jobSignal]);
          const list = await lists.read(target, readSignal);
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision)
            throw new DeviceError('sessionExpired', 410);
          const value = catalogs.publish(key, list, readSignal);
          return { value, partial: list.partial };
        },
        fallback(error) {
          throw error ?? new DeviceError('archiveUnavailable');
        },
      });
    };
    await idleReads.run(target.group, service, readAhead, 'catalogue');
    signal.throwIfAborted();
    return result ? catalogs.afterRefresh(key, result, interval) : defer();
  }

  return { catalogWarmupAllowed, warmCatalog };
}

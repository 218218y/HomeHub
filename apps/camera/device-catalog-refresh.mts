// Proactive recording catalogue reads: an idle read takes its own native lease,
// a live read borrows the session that is already streaming. At most one live
// read runs at a time, and `reading(session)` lets other commands stay out of it.
import type { archiveQueue } from './archive-queue.mts';

import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import type { ViewingSession } from './device-session.mts';
import { runTool } from './device-tool.mts';
import type { IdleCamera } from './idle-camera.mts';
import type { idleCatalog } from './idle-catalog.mts';
import type { liveRecordings } from './live-recording.mts';
import type { RecordingIndex } from './recording-catalog.mts';
import { recordingIndexKey, type createRecordingCatalogService } from './recording-catalog-service.mts';

type Sources = Inventory['sources'];
type AllowedIds = Set<string> | undefined;
interface CatalogRefreshOptions {
  allowlists: { idleCatalogIds: AllowedIds; liveCatalogIds: AllowedIds };
  archives: ReturnType<typeof archiveQueue>;
  sessions: Map<string, ViewingSession>;
  catalogs: ReturnType<typeof createRecordingCatalogService>;
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  recordings: Pick<ReturnType<typeof liveRecordings>, 'busy'> | null | undefined;
  idle: IdleCamera;
}

export function createCatalogRefresh({
  allowlists,
  archives,
  sessions,
  catalogs,
  idleReads,
  backgroundRecovery,
  recordings,
  idle,
}: CatalogRefreshOptions) {
  const { idleCatalogIds, liveCatalogIds } = allowlists;
  const serviceCatalogSubscriber = new AbortController().signal;
  let liveCatalogue: ViewingSession | undefined;

  function catalogWarmupAllowed(target: CameraTarget, id: string) {
    return (idleCatalogIds?.has(id) ?? true) && target.recordings && !target.missing;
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
    if (idle.occupied(target, configured) || liveCatalogue) return defer();
    let result: RecordingIndex | undefined;
    await idle.use({ target, configured, revision }, 'catalogue', signal, async idleSignal => {
      if (catalogs.state(key).refreshing) return;
      result = await catalogs.refresh(key, serviceCatalogSubscriber, {
        // Hold the warming lease until the native process has actually exited.
        cancelWhenUnobserved: false,
        async read(jobSignal) {
          const readSignal = AbortSignal.any([idleSignal, jobSignal]);
          try {
            const reply = await runTool(target, 'catalog', {}, readSignal);
            const result = JSON.parse(reply.toString());
            readSignal.throwIfAborted();
            backgroundRecovery.authenticated(target);
            if ((await cameraInventory({ cachedOnly: true })).revision !== revision)
              throw new DeviceError('sessionExpired', 410);
            readSignal.throwIfAborted();
            const value = catalogs.publish(key, result, readSignal);
            return { value, partial: result.partial };
          } catch (error) {
            if (readSignal.aborted) throw new DeviceError('cameraCancelled', 499);
            throw error;
          }
        },
        fallback(error) {
          throw error ?? new DeviceError('archiveUnavailable');
        },
      });
    });
    signal.throwIfAborted();
    return result ? catalogs.afterRefresh(key, result, interval) : defer();
  }

  function liveCatalogAllowed(target: CameraTarget, id: string) {
    return (
      target.direct &&
      target.recordings &&
      !target.missing &&
      (liveCatalogIds?.has(id) ?? (target.model === 'isa.camera.hlc7' && target.lens === '0'))
    );
  }

  async function refreshLiveCatalogue(
    target: CameraTarget,
    id: string,
    revision: string | undefined,
    owner: string,
    tab: string,
    signal: AbortSignal,
  ) {
    if (!liveCatalogAllowed(target, id) || !revision) throw new DeviceError('unsupported', 404);
    const session = sessions.get(target.group);
    if (
      !session ||
      session.id !== id ||
      session.owner !== owner ||
      session.tab !== tab ||
      session.revision !== revision
    ) {
      throw new DeviceError('cameraInUse', 409);
    }
    if (!liveCatalogIds && session.liveTransport !== 'cs2+tcp') throw new DeviceError('unsupported', 409);
    function available() {
      return (
        session &&
        sessions.get(target.group) === session &&
        !session.closing &&
        session.id === id &&
        session.owner === owner &&
        session.tab === tab &&
        session.revision === revision &&
        performance.now() - (session.catalogueSource?.firstMediaAt ?? Infinity) >= 1500 &&
        !liveCatalogue &&
        !idleReads.active &&
        (!session.talkTurn || session.talkTurn.state === 'stopped') &&
        (!session.recordingSource || !recordings!.busy(session.recordingSource.generation))
      );
    }
    const key = recordingIndexKey(target, revision);
    const interval = 120000;
    const current = await catalogs.current(key);
    const skip = catalogs.proactive(key, current, interval);
    if (skip) return skip;
    const defer = () => catalogs.attempt(key, catalogs.get(key) ?? current, 'deferred', Date.now() + 15000);
    if (!available() || archives.has(target.group)) return defer();
    const value = await catalogs.refresh(key, signal, {
      cancelWhenUnobserved: false,
      read: (workerSignal, onPromote) =>
        archives.run(
          target.group,
          workerSignal,
          async () => {
            if (!available()) throw new DeviceError('cameraInUse', 409);
            liveCatalogue = session;
            try {
              const result = await session.command<{ partial: boolean }>('catalog', {}, workerSignal);
              if (
                (await cameraInventory({ cachedOnly: true })).revision !== revision ||
                sessions.get(target.group) !== session ||
                session.closing
              )
                throw new DeviceError('sessionExpired', 410);
              workerSignal.throwIfAborted();
              const value = catalogs.publish(key, result, workerSignal);
              return { value, partial: result.partial };
            } finally {
              liveCatalogue = undefined;
            }
          },
          { catalogue: true, onPromote },
        ),
      fallback(error) {
        throw error ?? new DeviceError('archiveUnavailable');
      },
    });
    return catalogs.afterRefresh(key, value, interval);
  }

  const reading = (session: ViewingSession | null | undefined) => Boolean(session) && session === liveCatalogue;

  return { catalogWarmupAllowed, warmCatalog, liveCatalogAllowed, refreshLiveCatalogue, reading };
}

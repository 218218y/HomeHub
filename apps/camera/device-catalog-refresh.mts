// Proactive recording catalogue reads: an idle read takes its own native lease,
// a live read borrows the session that is already streaming. At most one live
// read runs at a time, and `reading(session)` lets other commands stay out of it.
import type { addressRecovery } from './address-recovery.mts';
import type { archiveQueue } from './archive-queue.mts';
import type { TalkSession } from './camera-talk.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import type { DeviceSession } from './device-session.mts';
import { runTool } from './device-tool.mts';
import { addressKey, type EngineStreams } from './camera-addresses.mts';
import type { idleCatalog } from './idle-catalog.mts';
import type { liveRecordings } from './live-recording.mts';
import type { RecordingIndex } from './recording-catalog.mts';
import { recordingIndexKey, type createRecordingCatalogService } from './recording-catalog-service.mts';

type Sources = Inventory['sources'];
type AllowedIds = Set<string> | undefined;
interface Groups {
  has: (group: string) => boolean;
}
// A viewing session with what the device service adds to it.
interface LiveSession
  extends Pick<DeviceSession, 'closing' | 'liveTransport' | 'command'>, Pick<TalkSession, 'talkTurn'> {
  id: string;
  owner: string;
  tab?: string;
  revision?: string;
  recordingSource?: { generation: string };
  catalogueSource?: { firstMediaAt?: number };
}
interface CatalogRefreshOptions {
  allowlists: { idleCatalogIds: AllowedIds; liveCatalogIds: AllowedIds };
  busy: Groups;
  controls: Groups;
  archives: ReturnType<typeof archiveQueue>;
  sessions: Map<string, LiveSession>;
  catalogs: ReturnType<typeof createRecordingCatalogService>;
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  recovery: Pick<ReturnType<typeof addressRecovery>, 'load'>;
  recordings: Pick<ReturnType<typeof liveRecordings>, 'busy'> | null | undefined;
  addressProjecting: (group: string) => boolean;
  liveFor: (did: string, configured: Sources) => boolean;
  engineUsesCamera: (did: string, configured: Sources, streams: EngineStreams) => boolean;
  readEngineStreams: (options: { signal: AbortSignal }) => Promise<EngineStreams | null>;
  prepareTarget: (target: CameraTarget, configured: Sources) => Promise<unknown>;
  exclusive: (
    target: CameraTarget,
    signal: AbortSignal,
    task: () => Promise<void>,
    session: undefined,
    warming: boolean,
  ) => Promise<unknown>;
}

export function createCatalogRefresh({
  allowlists,
  busy,
  controls,
  archives,
  sessions,
  catalogs,
  idleReads,
  backgroundRecovery,
  recovery,
  recordings,
  addressProjecting,
  liveFor,
  engineUsesCamera,
  readEngineStreams,
  prepareTarget,
  exclusive,
}: CatalogRefreshOptions) {
  const { idleCatalogIds, liveCatalogIds } = allowlists;
  const serviceCatalogSubscriber = new AbortController().signal;
  let liveCatalogue: LiveSession | undefined;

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
    const occupied = () =>
      busy.has(target.group) ||
      controls.has(target.group) ||
      archives.has(target.group) ||
      addressProjecting(target.group) ||
      liveFor(target.did, configured);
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
    if (occupied() || liveCatalogue) return defer();
    let result: RecordingIndex | undefined;
    await idleReads.run(target.group, signal, async idleSignal => {
      const records = await recovery.load().catch(() => null);
      if (!records || records[addressKey(target)] || occupied()) return;
      await prepareTarget(target, configured);
      if (occupied() || (await cameraInventory({ cachedOnly: true })).revision !== revision) return;
      idleSignal.throwIfAborted();
      if (occupied()) return;
      await exclusive(
        target,
        idleSignal,
        async () => {
          const engine = await readEngineStreams({ signal: AbortSignal.any([idleSignal, AbortSignal.timeout(2300)]) });
          idleSignal.throwIfAborted();
          if (
            backgroundRecovery.retryAt(target) ||
            !engine ||
            engineUsesCamera(target.did, configured, engine) ||
            liveFor(target.did, configured) ||
            catalogs.state(key).refreshing
          )
            return;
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
        },
        undefined,
        true,
      );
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

  const reading = (session: LiveSession | null | undefined) => Boolean(session) && session === liveCatalogue;

  return { catalogWarmupAllowed, warmCatalog, liveCatalogAllowed, refreshLiveCatalogue, reading };
}

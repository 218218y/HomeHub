// Proactive recording catalogue reads: an idle read takes its own native lease,
// a live read borrows the session that is already streaming. At most one live
// read runs at a time, and `reading(session)` lets other commands stay out of it.
import { cameraInventory } from './device-inventory.mjs';
import { DeviceError } from './device-protocol.mts';
import { runTool } from './device-tool.mjs';
import { addressKey } from './camera-addresses.mjs';
import { recordingIndexKey } from './recording-catalog-service.mts';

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
}) {
  const { idleCatalogIds, liveCatalogIds } = allowlists;
  const serviceCatalogSubscriber = new AbortController().signal;
  let liveCatalogue;

  function catalogWarmupAllowed(target, id) {
    return (idleCatalogIds?.has(id) ?? true) && target.recordings && !target.missing;
  }

  async function warmCatalog(target, id, configured, revision, signal) {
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
        ...catalogs.attempt(key, current, 'deferred', Math.max(retryAt, Date.parse(skip?.nextAllowedAt) || 0)),
        reason: 'connectionCooldown',
      };
    if (skip) return skip;
    const defer = () => catalogs.attempt(key, catalogs.get(key) ?? current, 'deferred', Date.now() + 15000);
    if (occupied() || liveCatalogue) return defer();
    let result;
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
                const result = JSON.parse(await runTool(target, 'catalog', {}, readSignal));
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

  function liveCatalogAllowed(target, id) {
    return (
      target.direct &&
      target.recordings &&
      !target.missing &&
      (liveCatalogIds?.has(id) ?? (target.model === 'isa.camera.hlc7' && target.lens === '0'))
    );
  }

  async function refreshLiveCatalogue(target, id, revision, owner, tab, signal) {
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
        performance.now() - session.catalogueSource?.firstMediaAt >= 1500 &&
        !liveCatalogue &&
        !idleReads.active &&
        (!session.talkTurn || session.talkTurn.state === 'stopped') &&
        (!session.recordingSource || !recordings.busy(session.recordingSource.generation))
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
              const result = await session.command('catalog', {}, workerSignal);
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

  const reading = session => Boolean(session) && session === liveCatalogue;

  return { catalogWarmupAllowed, warmCatalog, liveCatalogAllowed, refreshLiveCatalogue, reading };
}

// The camera service of this computer: joins who holds each camera, its address, its sessions, recordings and routes.
import { createHash } from 'node:crypto';
import { addressKey } from './camera-persistence.mts';
import type { OutgoingHttpHeaders } from 'node:http';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { addressConflicts } from './address-conflicts.mts';
import { classifyAddressRecovery } from './address-recovery.mts';
import { archiveFiles } from './archive-files.mts';
import { archiveQueue } from './archive-queue.mts';
import type { UpdateStream } from './camera-addresses.mts';
import { createCameraEvents } from './camera-events.mts';
import { cameraPowerState } from './camera-power-state.mts';
import { createCameraPower, hasLiveQuality } from './camera-power.mts';
import { supportsTalk } from './camera-talk.mts';
import { backgroundConnectionRecovery } from './connection-recovery.mts';
import { createCameraAddressing } from './device-addressing.mts';
import { createArchiveRoutes } from './device-archive-routes.mts';
import { createCatalogRefresh } from './device-catalog-refresh.mts';
import { recentFailures } from './device-failures.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { createLiveSessions, sharedPair } from './device-live.mts';
import { createCameraOccupancy, engineUsesCamera, type ReadEngineStreams } from './device-occupancy.mts';
import { DeviceError } from './device-protocol.mts';
import { createRecordingRoutes } from './device-recording-routes.mts';
import { channelAllowlist, groupKey, targetFor, type Send } from './device-request.mts';
import { createDeviceRoutes } from './device-routes.mts';
import { hasReadOnlyCameraSettings, createCameraSettings } from './device-settings.mts';
import { activeWorkers, runTool, stopWorkers, verifyBuild } from './device-tool.mts';
import { idleCatalog } from './idle-catalog.mts';
import { liveRecordings } from './live-recording.mts';
import { waitForNativeRelease } from './native-camera-leases.mts';
import { createRecordingCatalogService } from './recording-catalog-service.mts';
import { dataDirectory } from './runtime-paths.mts';

type Sources = Inventory['sources'];
interface DeviceServiceOptions {
  readEngineStreams: ReadEngineStreams;
  updateSource: UpdateStream;
  cameraId: (name: string) => string;
  send: Send;
  headers: OutgoingHttpHeaders;
  origin: string;
}

// Recordings of the live picture on this computer, unless the folder or the limit that was set is not usable.
function localRecordings() {
  const path = process.env.CAMERA_LIVE_RECORDING_DIRECTORY;
  const budget = Number(process.env.CAMERA_LIVE_RECORDING_MAX_MIB ?? 10240);
  if ((path && !isAbsolute(path)) || !Number.isSafeInteger(budget) || budget < 16 || budget > 102400) return undefined;
  return liveRecordings(path || fileURLToPath(new URL('live-recordings/', dataDirectory)), {
    maxBytes: budget * 1024 * 1024,
  });
}

export function createDeviceService({
  readEngineStreams,
  updateSource,
  cameraId,
  send,
  headers,
  origin,
}: DeviceServiceOptions) {
  const power = createCameraPower({ journal: cameraPowerState(dataDirectory), runTool });
  const settings = createCameraSettings();
  const backgroundRecovery = backgroundConnectionRecovery();
  const failures = recentFailures(backgroundRecovery);
  const { rememberError } = failures;
  const idleReads = idleCatalog();
  const occupancy = createCameraOccupancy({ power, idleReads, backgroundRecovery, readEngineStreams });
  const { busy, sessions, live, controls, shared, liveFor, waitCamera, exclusive } = occupancy;
  const addressing = createCameraAddressing({ occupancy, readEngineStreams, updateSource, rememberError });
  const { addresses, recovery, projecting, prepareTarget, settleAddress } = addressing;
  const events = createCameraEvents<CameraTarget>({
    secret: groupKey,
    runTool,
    currentRevision: async () => (await cameraInventory({ cachedOnly: true })).revision,
  });
  const catalogs = createRecordingCatalogService(new URL('recording-catalog-cache.json', dataDirectory));
  const recordings = localRecordings();
  const archives = archiveQueue();
  const files = archiveFiles(fileURLToPath(new URL('archive-cache/', dataDirectory)));
  const recordingRoutes = createRecordingRoutes({
    recordings,
    archives,
    cameraId,
    send,
    headers,
    origin,
    allowlists: {
      recordingIds: channelAllowlist(process.env.CAMERA_LIVE_RECORDING_IDS),
      engineRecordingIds: channelAllowlist(process.env.CAMERA_GO2RTC_RECORDING_IDS ?? '')!,
      archiveRecordingIds: channelAllowlist(process.env.CAMERA_ARCHIVE_RECORDING_IDS),
    },
  });
  const catalogRefresh = createCatalogRefresh({
    busy,
    controls,
    archives,
    sessions,
    catalogs,
    idleReads,
    backgroundRecovery,
    recovery,
    recordings,
    liveFor,
    engineUsesCamera,
    readEngineStreams,
    prepareTarget,
    exclusive,
    addressProjecting: projecting,
    allowlists: {
      idleCatalogIds: channelAllowlist(process.env.CAMERA_CATALOG_IDLE_IDS),
      liveCatalogIds: channelAllowlist(process.env.CAMERA_CATALOG_LIVE_IDS),
    },
  });
  const serveArchive = createArchiveRoutes({
    sessions,
    catalogs,
    idleReads,
    archives,
    files,
    recordings,
    recordingRoutes,
    backgroundRecovery,
    exclusive,
    waitCamera,
    headers,
    origin,
    send,
  });

  const liveSessions = createLiveSessions({
    occupancy,
    addressing,
    power,
    idleReads,
    backgroundRecovery,
    catalogRefresh,
    recordingRoutes,
    rememberError,
    cameraId,
  });
  const { handle } = createDeviceRoutes({
    occupancy,
    addressing,
    live: liveSessions,
    power,
    settings,
    events,
    archives,
    catalogs,
    idleReads,
    backgroundRecovery,
    catalogRefresh,
    recordingRoutes,
    serveArchive,
    rememberError,
    preparePowerChange,
    capabilities,
    cameraId,
    send,
    headers,
    origin,
  });

  // A camera is switched off only while nobody uses it, here or through the engine.
  async function preparePowerChange(
    target: CameraTarget,
    configured: Sources,
    request: { on: boolean },
    signal: AbortSignal,
  ) {
    await idleReads.preempt(target.group);
    signal.throwIfAborted();
    if (!request.on) {
      const current = busy.get(target.group);
      if (current?.signal.aborted || sessions.get(target.group)?.closing || shared.get(target.group)?.stopping) {
        await waitForNativeRelease(current, true, signal);
      }
      const occupied = () =>
        busy.has(target.group) ||
        controls.has(target.group) ||
        archives.has(target.group) ||
        projecting(target.group) ||
        liveFor(target.did, configured);
      if (occupied()) throw new DeviceError('cameraInUse', 409);
      const streams = await readEngineStreams({ signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
      signal.throwIfAborted();
      if (!streams) throw new DeviceError('engineUnavailable', 503);
      if (occupied() || engineUsesCamera(target.did, configured, streams)) throw new DeviceError('cameraInUse', 409);
    }
  }

  async function capabilities(configured: Sources) {
    await power.load();
    const pending = await recovery.load().catch(() => null);
    const targets = [...configured].map(([name, source]) => [name, targetFor(source)!] as const);
    power.observeBlocked(targets.map(([, target]) => target));
    return new Map(
      targets.map(([name, target]) => {
        const { group, recordings, move, direct, singleSource } = target;
        const id = cameraId(name);
        const addressStatus = !pending ? 'unknown' : pending[addressKey(target)] ? 'recovering' : 'ready';
        return [
          name,
          {
            id,
            group,
            recordings,
            move,
            direct,
            locate: singleSource === true,
            addressStatus,
            ...power.capability(target),
            ...(hasReadOnlyCameraSettings(target) && { settings: true }),
            ...(recordings && !target.missing && { eventMetadata: true }),
            ...(hasLiveQuality(target) && { liveQuality: true }),
            ...(target.model === 'isa.camera.hlc7' && { originalHighProfile: true }),
            ...(catalogRefresh.catalogWarmupAllowed(target, id) && { catalogWarmup: true }),
            ...(catalogRefresh.liveCatalogAllowed(target, id) && { catalogLiveTrial: true }),
            ...(recordingRoutes.liveRecordingAllowed(target, id) && { liveRecording: true }),
            ...(recordingRoutes.engineRecordingAllowed(id) && { go2rtcRecording: true }),
            ...(recordingRoutes.archiveRecordingAllowed(target, id) && { archiveRecording: true }),
            ...(sharedPair(configured, target) && { sharedLive: true }),
            ...(supportsTalk(target) && {
              talk: true,
              ...(target.model === 'mxiang.camera.c500os' && { talkWideband: true }),
              ...(target.model === 'isa.camera.hlc7' && { talkPCMA: true }),
            }),
            ...(target.label && { displayName: target.label }),
            ...(target.missing && { missingFromAccount: true }),
            archiveLocalPilot: direct && recordings && target.model === 'isa.camera.hlc7' && target.lens === '0',
          },
        ];
      }),
    );
  }

  function identities(sources: Sources) {
    return new Map(
      [...sources].map(([name, source]) => [
        name,
        'device-' +
          createHash('sha256')
            .update(JSON.stringify([source.did, source.lens]))
            .digest('hex')
            .slice(0, 24),
      ]),
    );
  }

  async function health() {
    const handoffs = occupancy.handoffs();
    const [{ executable, sources, issue }, { build, verified }, addressSettingsIssue, records] = await Promise.all([
      cameraInventory(),
      verifyBuild(),
      addresses.issue(),
      recovery.load().catch(() => null),
    ]);
    const recoveryState = records && !issue ? classifyAddressRecovery(records, sources) : null;
    if (recoveryState && process.env.HOMEHUB_PREFLIGHT !== '1') {
      for (const source of recoveryState.matched.values())
        void settleAddress(targetFor(source)!, sources).catch(() => {});
    }
    return {
      available: !issue,
      executable,
      inventoryReadable: !issue,
      manifestVerified: verified,
      build,
      issue: issue ?? (verified ? null : 'unverifiedBuild'),
      addressSettingsIssue,
      addressRecoveryPending: records ? Object.keys(records).length : 0,
      addressRecoveryIssue: records ? null : 'addressRecoveryUnreadable',
      addressRecoveryOrphans: recoveryState?.orphans ?? null,
      addressConflicts: addressConflicts.list(),
      sessions: sessions.size + shared.size,
      processes: activeWorkers(),
      cameraLeases: busy.size,
      controlReservations: controls.size,
      archiveRequests: archives.size,
      archiveCache: files.health(),
      eventCache: events.health(),
      configuredChannels: sources.size,
      directChannels: [...sources.values()].filter(source => source.direct === true).length,
      liveClients: live.size,
      recentSignInFailure: failures.lastSignInFailure(),
      recentErrors: failures.list(),
      ...(handoffs && { handoffs }),
    };
  }

  async function drain() {
    recordingRoutes.closeCaptures('serviceStopping');
    const saving = recordings?.drain();
    archives.close();
    const warming = idleReads.close();
    const closingCatalogs = catalogs.close();
    const closingEvents = events.close();
    occupancy.closeControls();
    const deadline = performance.now() + 8000;
    while ((activeWorkers() || archives.size) && performance.now() < deadline) await delay(100);
    await stopWorkers();
    await warming;
    if (saving) await Promise.race([saving, delay(6000, undefined, { ref: false })]);
    await files.close();
    await Promise.all([closingCatalogs, closingEvents]);
  }

  return {
    handle,
    holdLive: liveSessions.holdLive,
    holdArchive: liveSessions.holdArchive,
    streamLive: liveSessions.streamLive,
    recordEngineStream: recordingRoutes.recordEngineStream,
    identities,
    capabilities,
    health,
    drain,
  };
}

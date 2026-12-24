import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bindDeviceSession, type ViewingSession } from './device-session.mts';
import { supportsTalk, talkCommand, talkRequestLimit, otherTalkActive } from './camera-talk.mts';
import { createSharedLive } from './shared-live.mts';
import { archiveFiles } from './archive-files.mts';
import {
  addressKey,
  applyCameraAddress,
  cameraAddresses,
  privateAddress,
  type EngineStreams,
  type UpdateStream,
} from './camera-addresses.mts';
import { addressConflicts } from './address-conflicts.mts';
import { addressRecovery, classifyAddressRecovery, reconcileAddress } from './address-recovery.mts';
import { dataDirectory } from './runtime-paths.mts';
import { archiveQueue } from './archive-queue.mts';
import { cachedCatalog } from './recording-catalog.mts';
import { createRecordingCatalogService, recordingIndexKey } from './recording-catalog-service.mts';
import { createCameraEvents } from './camera-events.mts';
import { idleCatalog } from './idle-catalog.mts';
import { addressLookupGate, backgroundConnectionRecovery } from './connection-recovery.mts';
import { liveRecordings } from './live-recording.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { activeWorkers, runTool, startTool, stopWorkers, verifyBuild } from './device-tool.mts';
import { cameraPowerState } from './camera-power-state.mts';
import { canSwitchPower, createCameraPower, hasLiveQuality } from './camera-power.mts';
import { createArchiveRoutes, type ArchiveReply } from './device-archive-routes.mts';
import { createCatalogRefresh } from './device-catalog-refresh.mts';
import { DeviceError, mediaQueueLimit, videoType } from './device-protocol.mts';
import { createRecordingRoutes } from './device-recording-routes.mts';
import {
  channelAllowlist,
  directions,
  groupKey,
  input,
  motorStepGate,
  nativeWindowAuthorized,
  supportsDirect,
  targetFor,
  viewId,
  type Send,
} from './device-request.mts';
import { leaseCheckMs } from './live-socket.mts';
import { requireArchiveSession } from './archive-request.mts';
import { nativeCameraLeases, waitForNativeRelease, type NativeSessionOwner } from './native-camera-leases.mts';
export { waitForNativeRelease } from './native-camera-leases.mts';

type Sources = Inventory['sources'];
type Receiver = (kind: string, bytes: Buffer) => unknown;
type Trace = (stage: string, counts?: object) => void;
type SharedGroup = ReturnType<typeof createSharedLive> & { physicalHost?: string };
// A page that shows this camera through go2rtc.
interface LiveInterest {
  name: string;
  did: string | undefined;
  tab: string | null;
  close: () => void;
}
// A page that was promised the camera's own connection and has not opened it yet.
interface Reservation {
  ticket: string;
  owner: string;
  tab: string;
  id: string;
  trace: Trace | undefined;
  timer: NodeJS.Timeout;
}
interface RecentError {
  code: string;
  at: string;
  operation?: string;
  camera?: string;
  model?: string;
  lens?: string;
  media?: object;
}
interface Handoff {
  correlation: string;
  direction: string;
  events: object[];
}
interface SessionStart {
  ticket?: string | null;
  tab?: string | null;
  revision?: string | undefined;
  recordingSource?: { generation: string } | undefined;
  liveQuality?: string | undefined;
}
interface DeviceServiceOptions {
  readEngineStreams: (options?: { signal?: AbortSignal }) => Promise<EngineStreams | null>;
  updateSource: UpdateStream;
  cameraId: (name: string) => string;
  send: Send;
  headers: OutgoingHttpHeaders;
  origin: string;
}

export function createDeviceService({
  readEngineStreams,
  updateSource,
  cameraId,
  send,
  headers,
  origin,
}: DeviceServiceOptions) {
  const busy = nativeCameraLeases();
  const sessions = new Map<string, ViewingSession>();
  const live = new Map<symbol, LiveInterest>();
  const controls = new Map<string, Reservation>();
  const shared = new Map<string, SharedGroup>();
  const power = createCameraPower({ journal: cameraPowerState(dataDirectory), runTool });
  const settingWrites = new Set<string>();
  const cameraSettingNames = new Set([
    'surveillance',
    'motionTracking',
    'humanTracking',
    'indicatorLight',
    'timeWatermark',
    'wideDynamicRange',
    'lowLightColor',
    'distortionCorrection',
    'aiFrame',
  ]);
  const numericCameraSettings = new Map([
    ['nightShot', [0, 1, 2]],
    ['imageRollover', [0, 180]],
    ['hdrMode', [0, 1, 2]],
  ]);
  const validSettingValue = (key: string, value: unknown) =>
    numericCameraSettings.has(key)
      ? numericCameraSettings.get(key)!.includes(value as number)
      : cameraSettingNames.has(key) && typeof value === 'boolean';
  const knownSetting = (key: string) => cameraSettingNames.has(key) || numericCameraSettings.has(key);
  async function changeSetting<T>(target: CameraTarget, work: () => Promise<T>) {
    if (settingWrites.has(target.group)) throw new DeviceError('cameraBusy', 409);
    settingWrites.add(target.group);
    try {
      return await work();
    } finally {
      settingWrites.delete(target.group);
    }
  }
  const events = createCameraEvents<CameraTarget>({
    secret: groupKey,
    runTool,
    currentRevision: async () => (await cameraInventory({ cachedOnly: true })).revision,
  });
  function liveFor(did: string, configured: Sources) {
    for (const interests of live.values()) {
      if (interests.did === did || (!interests.did && configured.get(interests.name)?.did === did)) return true;
    }
    return false;
  }
  const motorSteps = motorStepGate();
  const recentErrors: RecentError[] = [];
  const backgroundRecovery = backgroundConnectionRecovery();
  const traceHandoffs = process.env.CAMERA_HANDOFF_DIAGNOSTICS === '1';
  const handoffs: Handoff[] = [];
  const addressAttempts = addressLookupGate();
  const addressProjection = new Map<string, Promise<unknown>>();
  const recovery = addressRecovery(dataDirectory);
  const recoveryAttempts = new Map<string, { running?: Promise<boolean>; retryAt?: number }>();
  const addresses = cameraAddresses(dataDirectory);
  const catalogs = createRecordingCatalogService(new URL('recording-catalog-cache.json', dataDirectory));
  const idleReads = idleCatalog();
  const recordingPath = process.env.CAMERA_LIVE_RECORDING_DIRECTORY;
  const recordingBudget = Number(process.env.CAMERA_LIVE_RECORDING_MAX_MIB ?? 10240);
  const recordings =
    (!recordingPath || isAbsolute(recordingPath)) &&
    Number.isSafeInteger(recordingBudget) &&
    recordingBudget >= 16 &&
    recordingBudget <= 102400
      ? liveRecordings(recordingPath || fileURLToPath(new URL('live-recordings/', dataDirectory)), {
          maxBytes: recordingBudget * 1024 * 1024,
        })
      : undefined;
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
    addressProjecting: group => addressProjection.has(group),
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
        addressProjection.has(target.group) ||
        liveFor(target.did, configured);
      if (occupied()) throw new DeviceError('cameraInUse', 409);
      const streams = await readEngineStreams({ signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
      signal.throwIfAborted();
      if (!streams) throw new DeviceError('engineUnavailable', 503);
      if (occupied() || engineUsesCamera(target.did, configured, streams)) throw new DeviceError('cameraInUse', 409);
    }
  }

  function beginHandoff(target: CameraTarget, direction: string): Trace | undefined {
    if (!traceHandoffs || target.model !== 'mxiang.camera.c500os') return undefined;
    const now = performance.now();
    const flow: Handoff = { correlation: randomBytes(8).toString('hex'), direction, events: [] };
    handoffs.push(flow);
    if (handoffs.length > 20) handoffs.shift();
    return (stage, counts) => {
      if (flow.events.length < 16)
        flow.events.push({ stage, elapsedMs: Math.round(performance.now() - now), ...counts });
    };
  }

  async function streams() {
    const state = await readEngineStreams();
    if (!state) throw new DeviceError('engineUnavailable', 503);
    return state;
  }

  function writeVideo(response: ServerResponse, kind: string, bytes: Buffer) {
    if (kind === 'F') {
      const type = bytes.toString('ascii');
      if (!videoType.test(type) || response.headersSent) throw new DeviceError('clipIncomplete');
      response.writeHead(200, { ...headers, 'Content-Type': type });
      response.flushHeaders();
    } else if (kind === 'M' && response.headersSent) {
      if (response.writableLength > mediaQueueLimit || response.destroyed) throw new DeviceError('cameraUnavailable');
      response.write(bytes);
    }
  }

  async function startSession(
    target: CameraTarget,
    configured: Sources,
    id: string,
    owner: string,
    signal: AbortSignal,
    review: boolean,
    onLive?: Receiver,
    onReady?: () => void,
    { ticket, tab, revision, recordingSource, liveQuality }: SessionStart = {},
  ) {
    await exclusive(
      target,
      signal,
      async trace => {
        await waitCamera(target.did, configured, signal, trace);
        signal.throwIfAborted();
        const talk = !review && supportsTalk(target);
        const catalogueSource: ViewingSession['catalogueSource'] =
          !review && tab && catalogRefresh.liveCatalogAllowed(target, id) ? {} : undefined;
        let seenMedia = false;
        const observe =
          onLive && (trace || catalogueSource)
            ? (kind: string, bytes: Buffer) => {
                if (kind === 'F') trace?.('nativeFormat');
                if (!seenMedia && kind === 'M' && bytes.toString('ascii', 4, 8) === 'moof') {
                  seenMedia = true;
                  trace?.('nativeFragment');
                  if (catalogueSource) catalogueSource.firstMediaAt = performance.now();
                }
                return onLive(kind, bytes);
              }
            : onLive;
        const run = async (): Promise<Error | undefined> => {
          const opening = bindDeviceSession(
            await startTool(target, 'session', { review, liveQuality, ...(talk && { talk }) }, signal),
            { signal, review, onLive: observe },
          );
          trace?.('nativeWorkerStarted');
          const session: ViewingSession = Object.assign(opening, {
            id,
            owner,
            talk,
            talkPCMA: talk && target.model === 'isa.camera.hlc7',
            tab,
            revision,
            recordingSource,
            catalogueSource,
          });
          sessions.set(target.group, session);
          let opened = false;
          try {
            await session.ready;
            opened = true;
            backgroundRecovery.authenticated(target);
            if (review && !signal.aborted) onReady!();
            const error = await session.closed;
            if (error) throw error;
            if (!signal.aborted) throw new DeviceError('cameraUnavailable');
          } catch (error) {
            const message = (error as Error | undefined)?.message ?? '';
            if (
              opened ||
              seenMedia ||
              signal.aborted ||
              (!['transport', 'addressConflict'].includes(message) && !(review && message === 'sessionExpired'))
            )
              throw error;
            return error as Error;
          } finally {
            await session.stop();
            sessions.delete(target.group);
            trace?.('nativeWorkerReleased');
          }
        };
        // Nothing answered at the saved address. A router may have moved the
        // camera, and a page on another computer has no way to ask for a lookup.
        let unreachable = await run();
        // These cameras accept two or three viewers from all computers and phones
        // together and hang up on the next one. A place often frees up at once,
        // for example when the same person moves from one computer to another.
        for (let attempt = 0; unreachable?.message === 'sessionExpired'; attempt++) {
          if (attempt === 2) throw new DeviceError('cameraFull', 409);
          await delay(1200, undefined, { signal });
          unreachable = await run();
        }
        if (!unreachable) return;
        // Without a new address a recording still gets one more try: a camera with a
        // weak wireless link disappears for a few seconds and then answers again.
        // A second device at the same address is not a move, so nothing is searched.
        const moved = unreachable.message !== 'addressConflict' && (await relocate(target, configured, signal));
        if (!moved && !review) throw unreachable;
        const again = await run();
        if (again) throw again.message === 'sessionExpired' ? new DeviceError('cameraFull', 409) : again;
      },
      { owner, review, ticket, id, tab },
    );
  }

  // One lookup for a camera whose lease the caller already holds. It reports
  // whether a different, verified address is now in use.
  async function relocate(target: CameraTarget, configured: Sources, signal: AbortSignal) {
    if (!target.singleSource || addressAttempts.reserve(target.group)) return false;
    try {
      if (await addresses.issue()) return false;
      const { addressChanged } = await locate(target, configured, signal);
      return addressChanged;
    } catch (error) {
      signal.throwIfAborted();
      rememberError(error, signal, target, 'locate');
      return false;
    }
  }

  async function locate(target: CameraTarget, configured: Sources, signal: AbortSignal, repair = false) {
    const { host } = repair
      ? { host: target.connect || target.host }
      : JSON.parse((await runTool(target, 'locate', {}, signal)).toString());
    signal.throwIfAborted();
    if (!privateAddress(host)) throw new DeviceError('addressLookupFailed');
    const currentSources = await readEngineStreams({ signal });
    signal.throwIfAborted();
    const previous = target.connect;
    const moved = host !== (previous || target.host);
    if (!currentSources || target.unprojected) {
      if (repair) throw new DeviceError('engineUnavailable', 503);
      if (moved) await addresses.save(target, host);
      target.connect = host;
      return { changed: moved, addressChanged: moved };
    }
    try {
      const updated = await applyCameraAddress(
        configured,
        currentSources,
        target,
        host,
        previous,
        updateSource,
        streams,
        moved ? () => addresses.save(target, host) : undefined,
        recovery.transaction(target, host, previous ?? target.host),
        repair,
      );
      target.connect = host;
      return { changed: moved || updated, addressChanged: moved };
    } catch {
      throw await addressFailure(target);
    }
  }

  async function exclusive<T>(
    target: CameraTarget,
    signal: AbortSignal,
    task: (trace?: Trace) => Promise<T>,
    session?: NativeSessionOwner,
    warming = false,
  ) {
    await power.load();
    power.assertPowered(target);
    if (!warming) void idleReads.preempt(target.group);
    let reservation: Reservation | undefined;
    const lease = await busy.acquire(
      target.group,
      signal,
      session,
      () => Boolean(sessions.get(target.group)?.closing),
      () => {
        power.assertPowered(target);
        reservation = controls.get(target.group);
        if (reservation || session?.ticket) {
          if (
            !reservation ||
            reservation.ticket !== session?.ticket ||
            reservation.owner !== session.owner ||
            reservation.id !== session.id ||
            (session.tab && reservation.tab !== session.tab) ||
            session.review
          )
            throw new DeviceError('cameraInUse', 409);
          clearTimeout(reservation.timer);
          controls.delete(target.group);
          reservation.trace?.('ticketConsumed');
        }
      },
    );
    try {
      signal.throwIfAborted();
      return await task(reservation?.trace);
    } catch (error) {
      const code =
        error instanceof DeviceError && /^[A-Za-z]{1,32}$/.test(error.message) ? error.message : 'cameraUnavailable';
      if (!signal.aborted) backgroundRecovery.failed(target, code);
      reservation?.trace?.(signal.aborted ? 'cancelled' : 'nativeOpenOrStreamFailed', { code });
      throw error;
    } finally {
      lease.release();
    }
  }

  async function settleAddress(target: CameraTarget, configured: Sources) {
    const key = addressKey(target);
    const records = await recovery.load().catch(() => null);
    if (!records) return false;
    const entry = records[key];
    if (!entry) return true;
    const { group, did } = target;
    const recent = recoveryAttempts.get(key);
    if (recent?.running) return recent.running;
    if (
      busy.has(group) ||
      controls.has(group) ||
      addressProjection.has(group) ||
      liveFor(did, configured) ||
      performance.now() < (recent?.retryAt ?? 0)
    )
      return false;
    const attempt = {
      running: (async () => {
        if (await addresses.issue()) return false;
        const selected = (await addresses.get(target)) ?? target.host;
        if (!(await reconcileAddress(entry, target, selected, configured, streams, updateSource))) return false;
        await recovery.finish(key);
        return true;
      })()
        .catch(() => false)
        .then(restored => {
          if (restored) recoveryAttempts.delete(key);
          else recoveryAttempts.set(key, { retryAt: performance.now() + 5000 });
          return restored;
        }),
    };
    recoveryAttempts.set(key, attempt);
    return attempt.running;
  }

  async function addressFailure(target: CameraTarget) {
    const records = await recovery.load().catch(() => null);
    return !records || records[addressKey(target)]
      ? new DeviceError('addressRecoveryPending', 503)
      : new DeviceError('addressLookupFailed');
  }

  async function holdLive(name: string, tab: string | null, close: () => void, signal: AbortSignal) {
    await power.load();
    const { sources: configured, issue } = await cameraInventory();
    const source = configured.get(name);
    const target = targetFor(source);
    let trace: Trace | undefined;
    if (target) {
      power.assertPowered(target);
      void idleReads.preempt(target.group);
      if (controls.has(target.group)) return null;
      const native = busy.get(target.group);
      const group = shared.get(target.group);
      const sameLiveTab = Boolean(
        tab && !native?.session?.review && (native?.session?.tab === tab || group?.ownedByTab(tab)),
      );
      if (native) {
        trace = beginHandoff(target, 'xiaomiToGo2rtc');
        trace?.('nativeReleaseRequested');
        if (!(await waitForNativeRelease(native, sameLiveTab || group?.stopping || native.signal.aborted, signal))) {
          trace?.(signal.aborted ? 'cancelled' : 'nativeReleaseUnconfirmed');
          return null;
        }
        trace?.('nativeReleased');
      }
    }
    signal.throwIfAborted();
    const host = source?.singleSource && (await addresses.get(source));
    if (target && !addressProjection.has(target.group) && !(await settleAddress(target, configured)))
      throw new DeviceError('addressRecoveryPending', 503);
    signal.throwIfAborted();
    if (target ? busy.has(target.group) || controls.has(target.group) : issue && (busy.size > 0 || controls.size > 0))
      return null;
    if (target) power.assertPowered(target);
    const lease = Symbol();
    live.set(lease, { name, did: target?.did, tab, close });
    const release = () => live.delete(lease);
    try {
      if (host && source && target) {
        let update = addressProjection.get(target.group);
        if (!update) {
          update = streams()
            .then(state =>
              applyCameraAddress(
                configured,
                state,
                target,
                host,
                source.host,
                updateSource,
                streams,
                undefined,
                recovery.transaction(target, host, host),
              ),
            )
            .catch(async () => {
              throw await addressFailure(target);
            })
            .finally(() => addressProjection.delete(target.group));
          addressProjection.set(target.group, update);
        }
        await update;
      }
      trace?.('go2rtcProxyLeaseGranted');
      return release;
    } catch (error) {
      release();
      if (error instanceof DeviceError) throw error;
      throw new DeviceError('cameraUnavailable');
    }
  }

  function prepareControl(
    target: CameraTarget,
    configured: Sources,
    id: string,
    { tab, owner }: { tab: string; owner: string },
  ) {
    power.assertPowered(target);
    if (!viewId.test(tab ?? '') || !viewId.test(owner ?? '')) throw new DeviceError('invalidRequest', 400);
    if (busy.has(target.group)) throw new DeviceError('cameraInUse', 409);
    const previous = controls.get(target.group);
    if (previous) {
      if (previous.owner === owner && previous.tab === tab && previous.id === id) return previous.ticket;
      throw new DeviceError('cameraInUse', 409);
    }
    const viewers = [...live.values()].filter(item => (item.did ?? configured.get(item.name)?.did) === target.did);
    if (viewers.some(item => item.tab !== tab)) throw new DeviceError('cameraInUse', 409);
    const ticket = randomBytes(24).toString('hex');
    const trace = beginHandoff(target, 'go2rtcToXiaomi');
    trace?.('ticketIssued', { viewers: viewers.length });
    const entry: Reservation = {
      ticket,
      owner,
      tab,
      id,
      trace,
      timer: setTimeout(() => {
        if (controls.get(target.group) !== entry) return;
        controls.delete(target.group);
        trace?.('ticketExpired');
      }, 8000).unref(),
    };
    controls.set(target.group, entry);
    for (const item of viewers) item.close();
    return ticket;
  }

  function engineUsesCamera(did: string, configured: Sources, state: EngineStreams | null) {
    return Object.entries(state ?? {}).some(
      ([name, stream]) =>
        configured.get(name)?.did === did &&
        (stream!.consumers?.length ||
          stream!.producers?.some(producer => Object.keys(producer).some(key => key !== 'url'))),
    );
  }

  async function waitCamera(did: string, configured: Sources, signal: AbortSignal, trace?: Trace) {
    const wait = AbortSignal.any([signal, AbortSignal.timeout(2300)]);
    const deadline = performance.now() + 2300;
    try {
      for (;;) {
        wait.throwIfAborted();
        const state = liveFor(did, configured) ? null : await readEngineStreams({ signal: wait });
        const active = liveFor(did, configured) || engineUsesCamera(did, configured, state);
        if (!active) {
          trace?.('engineOwnershipReleased', { producers: 0, consumers: 0 });
          return;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new DeviceError('cameraInUse', 409);
        await delay(Math.min(230, remaining), undefined, { signal: wait });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (wait.aborted) throw new DeviceError('cameraInUse', 409);
      throw error;
    }
  }

  function sharedPair(configured: Sources, target: CameraTarget) {
    if (target.model !== 'mxiang.camera.c500os' || !target.sharedPeer) return false;
    const pair = [...configured].filter(
      ([, item]) =>
        item.did === target.did &&
        item.model === target.model &&
        item.host === target.host &&
        item.xiaomiAccount === target.xiaomiAccount,
    );
    return (
      pair.length === 2 &&
      pair.every(([, item]) => item.sharedPeer) &&
      pair.some(([, item]) => item.lens === '0') &&
      pair.some(([, item]) => item.lens === '1')
    );
  }

  async function sharedStream(
    target: CameraTarget,
    configured: Sources,
    owner: string,
    tab: string | null,
    signal: AbortSignal,
    onLive: Receiver,
    liveQuality?: string,
  ) {
    await power.load();
    power.assertPowered(target);
    await idleReads.preempt(target.group);
    signal.throwIfAborted();
    let group = shared.get(target.group);
    if (group?.stopping) {
      await group.closed;
      signal.throwIfAborted();
      group = shared.get(target.group);
    }
    // Returning from exclusive talk can reconnect both tiles while the worker drains.
    const closing = group ? undefined : busy.get(target.group);
    if (closing?.session?.tab === tab && (closing.signal.aborted || sessions.get(target.group)?.closing)) {
      await waitForNativeRelease(closing, true, signal);
      signal.throwIfAborted();
      group = shared.get(target.group);
    }
    if (group && group.physicalHost !== (target.connect || target.host)) throw new DeviceError('cameraInUse', 409);
    if (!group) {
      power.assertPowered(target);
      if (busy.has(target.group) || controls.has(target.group)) throw new DeviceError('cameraInUse', 409);
      const lease = busy.reserve(target.group, new AbortController().signal);
      group = createSharedLive(
        async ownerSignal => {
          await waitCamera(target.did, configured, ownerSignal);
          return startTool(target, 'sharedLive', { liveQuality }, ownerSignal);
        },
        error => {
          if (error instanceof DeviceError) backgroundRecovery.failed(target, error.message, 'sharedLive');
          shared.delete(target.group);
          lease.release();
        },
      );
      group.physicalHost = target.connect || target.host;
      shared.set(target.group, group);
    }
    return group.watch(
      target,
      owner,
      signal,
      (kind, bytes) => {
        if (kind === 'F') backgroundRecovery.authenticated(target);
        return onLive(kind, bytes);
      },
      tab,
      liveQuality,
    );
  }

  async function prepareTarget(target: CameraTarget, configured: Sources) {
    if (!target.singleSource) return;
    const [records, { host: selected, issue: settingsIssue }] = await Promise.all([
      recovery.load().catch(() => null),
      addresses.committed(target),
    ]);
    if (settingsIssue) throw new DeviceError(settingsIssue, 409);
    const entry = records?.[addressKey(target)];
    if (
      !records ||
      (entry &&
        (![entry.desired, entry.previous].includes(selected ?? target.host) ||
          entry.channels.some(
            name => !configured.has(name) || addressKey(configured.get(name)!) !== addressKey(target),
          )))
    )
      throw new DeviceError('addressRecoveryPending', 503);
    // Native workers use the committed address. The go2rtc projection is
    // reconciled separately, and waitCamera still enforces exclusive ownership.
    target.connect = selected;
  }

  function rememberError(
    error: unknown,
    signal: AbortSignal,
    target: CameraTarget | null | undefined,
    operation: string,
    id?: string,
    media?: object,
  ) {
    const status = (error as { status?: number } | undefined)?.status ?? 502;
    if (signal.aborted || (status < 500 && !(operation === 'locate' && status === 409))) return;
    const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
    backgroundRecovery.failed(target, code, operation);
    recentErrors.push({
      code,
      at: new Date().toISOString(),
      ...(operation && { operation }),
      ...(id && { camera: id }),
      ...(target?.model && { model: target.model, lens: target.lens }),
      ...(media && { media }),
    });
    if (recentErrors.length > 12) recentErrors.shift();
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

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (await recordingRoutes.handle(req, res, url)) return true;
    const handler = url.pathname.match(
      /^\/api\/(?:device-capabilities|devices\/([a-f0-9]{24})\/(step|archive|session|locate|control|talk|power|settings|events|event-image|catalog-warmup|catalog-live|quality)(?:\/(\d{1,10}))?)$/,
    );
    if (!handler) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const json = (data: unknown, code = 200) => send(res, code, 'application/json', JSON.stringify(data));
    const reply: ArchiveReply = { output: undefined };
    let resolved: CameraTarget | null = null;
    const [, id, action = '', startText] = handler;
    try {
      const download = action === 'archive' && startText !== undefined && url.searchParams.get('download') === '1';
      const prepare = download && req.method === 'POST';
      const exportDuration = download ? url.searchParams.get('duration') : null;
      if (
        exportDuration !== null &&
        (!/^[1-9]\d{0,2}$/.test(exportDuration) ||
          Number(exportDuration) > 900 ||
          url.searchParams.getAll('duration').length !== 1)
      ) {
        throw new DeviceError('invalidRequest', 400);
      }
      const nativeToken = req.headers['x-camera-archive-long-native'];
      const longNative = nativeToken !== undefined;
      const scanToken = req.headers['x-camera-archive-scan-four'];
      const scanFour = scanToken !== undefined;
      if (
        scanFour &&
        (longNative ||
          action !== 'archive' ||
          startText === undefined ||
          download ||
          req.method !== 'GET' ||
          process.env.CAMERA_ARCHIVE_HLC7_SCAN_FOUR !== '1' ||
          !nativeWindowAuthorized(scanToken))
      ) {
        throw new DeviceError('unsupported', 403);
      }
      if (
        longNative &&
        (action !== 'archive' ||
          startText === undefined ||
          download ||
          req.method !== 'GET' ||
          !nativeWindowAuthorized(nativeToken))
      )
        throw new DeviceError('unsupported', 403);
      if (
        ['step', 'locate', 'control', 'talk', 'catalog-warmup', 'catalog-live', 'quality'].includes(action) ||
        (['power', 'settings'].includes(action) && req.method === 'POST')
      ) {
        if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-camera-action'] !== action)
          throw new DeviceError('invalidRequest', 403);
      } else if (prepare) {
        if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'download') {
          throw new DeviceError('invalidRequest', 403);
        }
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          throw new DeviceError('invalidRequest', 400);
        }
      } else if (!(req.method === 'GET' || req.method === 'HEAD')) {
        throw new DeviceError('invalidRequest', 405);
      }
      const cacheOnly = url.searchParams.has('cacheOnly');
      if (cacheOnly && (action !== 'archive' || startText !== undefined || req.method !== 'GET')) {
        throw new DeviceError('invalidRequest', 400);
      }
      const {
        sources: configured,
        issue,
        revision,
      } = await cameraInventory({
        cachedOnly:
          cacheOnly ||
          action === 'catalog-warmup' ||
          action === 'catalog-live' ||
          action === 'quality' ||
          url.searchParams.has('cached') ||
          (download && !prepare),
      });
      if (!id) {
        const devices = [...(await capabilities(configured)).values()];
        json({ devices, inventoryAvailable: !issue });
        return true;
      }
      if (issue === 'unverifiedBuild') throw new DeviceError(issue, 503);
      const name = [...configured.keys()].find(name => cameraId(name) === id);
      const target = targetFor(configured.get(name!));
      resolved = target;
      if (action === 'event-image') {
        if (req.method !== 'GET' || startText !== undefined) throw new DeviceError('invalidRequest', 400);
        const image = await events.image(target, revision!, url.searchParams, abort.signal);
        abort.signal.throwIfAborted();
        send(res, 200, 'image/jpeg', image);
        return true;
      }
      if (action === 'events') {
        if (req.method !== 'GET' || startText !== undefined) throw new DeviceError('invalidRequest', 400);
        json(await events.events(target, revision!, url.searchParams, abort.signal));
        return true;
      }
      if (action === 'power') {
        if (!target || !canSwitchPower(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        if (req.method === 'GET') json(await power.readPower(target, abort.signal));
        else if (req.method === 'POST') {
          const request = await input(req);
          if (
            !request ||
            Object.keys(request).length !== 2 ||
            typeof request.on !== 'boolean' ||
            typeof request.expected !== 'boolean'
          )
            throw new DeviceError('invalidRequest', 400);
          json(
            await changeSetting(target, () =>
              power.changePower(target, request, abort.signal, (device, change, signal) =>
                preparePowerChange(device, configured, change, signal),
              ),
            ),
          );
        } else throw new DeviceError('invalidRequest', 405);
        return true;
      }
      if (action === 'settings') {
        if (!target || !canSwitchPower(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const read = async (settings: object | undefined, signal: AbortSignal) => {
          const reply = await runTool(target, 'cameraSettings', settings ? { settings } : {}, signal);
          const result = JSON.parse(reply.toString());
          if (
            !result?.values ||
            typeof result.values !== 'object' ||
            Array.isArray(result.values) ||
            Object.entries(result.values).some(([key, value]) => !validSettingValue(key, value)) ||
            Object.keys(result.values).some(key => numericCameraSettings.has(key) && !result.options?.[key]) ||
            !Array.isArray(result.writable) ||
            result.writable.some((key: string) => !knownSetting(key) || !Object.hasOwn(result.values, key)) ||
            (result.options !== undefined &&
              (!result.options ||
                typeof result.options !== 'object' ||
                Array.isArray(result.options) ||
                Object.entries(result.options).some(
                  ([key, options]) =>
                    !numericCameraSettings.has(key) ||
                    !Object.hasOwn(result.values, key) ||
                    !Array.isArray(options) ||
                    !options.length ||
                    options.length > 5 ||
                    options.some(
                      option =>
                        !option ||
                        !validSettingValue(key, option.value) ||
                        typeof option.label !== 'string' ||
                        !/^(on|off|automatic|(?:0|180)°)$/.test(option.label),
                    ) ||
                    new Set(options.map(option => option.value)).size !== options.length ||
                    !options.some(option => option.value === result.values[key]),
                )))
          ) {
            throw new DeviceError('cameraSettingsUnverified', 502);
          }
          return result;
        };
        if (req.method === 'GET') json(await read(undefined, abort.signal));
        else if (req.method === 'POST') {
          const request = await input(req);
          if (
            !request ||
            Object.keys(request).length !== 3 ||
            !knownSetting(request.setting) ||
            !validSettingValue(request.setting, request.expected) ||
            !validSettingValue(request.setting, numericCameraSettings.has(request.setting) ? request.value : request.on)
          ) {
            throw new DeviceError('invalidRequest', 400);
          }
          abort.signal.throwIfAborted();
          // Once the write begins, complete readback even if the browser closes.
          json(await changeSetting(target, () => read(request, AbortSignal.timeout(26000))));
        } else throw new DeviceError('invalidRequest', 405);
        return true;
      }
      if (action === 'quality') {
        if (!target || !hasLiveQuality(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const body = await input(req);
        if (
          !body ||
          Object.keys(body).length !== 3 ||
          ![body.view, body.tab].every(value => typeof value === 'string' && viewId.test(value)) ||
          !['low', 'high'].includes(body.quality)
        )
          throw new DeviceError('invalidRequest', 400);
        const { view, tab, quality } = body;
        const session = sessions.get(target.group);
        const group = shared.get(target.group);
        if (archives.has(target.group) || recordingRoutes.recordingView(id, view, tab))
          throw new DeviceError('cameraBusy', 409);
        if (group) await group.quality(target, view, tab, abort.signal, quality);
        else {
          if (
            !session ||
            session.id !== id ||
            session.owner !== view ||
            session.tab !== tab ||
            session.closing ||
            session.revision !== revision
          ) {
            throw new DeviceError('sessionExpired', 410);
          }
          if (catalogRefresh.reading(session)) throw new DeviceError('cameraBusy', 409);
          await session.command('quality', { liveQuality: quality }, abort.signal);
        }
        if (!abort.signal.aborted) json({ sent: true });
        return true;
      }
      if (action === 'catalog-live') {
        if (!target || startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const { view, tab } = (await input(req)) ?? {};
        if (![view, tab].every(value => typeof value === 'string' && viewId.test(value)))
          throw new DeviceError('invalidRequest', 400);
        const result = await catalogRefresh.refreshLiveCatalogue(target, id, revision, view, tab, abort.signal);
        if (!abort.signal.aborted) json(result);
        return true;
      }
      if (action === 'catalog-warmup') {
        if (
          startText !== undefined ||
          url.search ||
          req.headers['transfer-encoding'] ||
          Number(req.headers['content-length'] || 0) !== 0
        ) {
          throw new DeviceError('invalidRequest', 400);
        }
        if (!target) throw new DeviceError('unsupported', 404);
        try {
          const result = await catalogRefresh.warmCatalog(target, id, configured, revision, abort.signal);
          if (!abort.signal.aborted) json(result);
        } catch (error) {
          if (abort.signal.aborted) return true;
          const code = error instanceof DeviceError ? error.message : undefined;
          // A background failure is an advisory result, not a successful
          // refresh. Preserve it in health and advertise the real cooldown.
          if (
            ![
              'deviceAuthentication',
              'deviceAuthResponse',
              'profileSignIn',
              'profileUnavailable',
              'transport',
              'addressConflict',
              'cameraUnavailable',
            ].includes(code ?? '')
          )
            throw error;
          rememberError(error, abort.signal, target, action, id);
          const key = recordingIndexKey(target, revision);
          const retryAt = Math.max(
            Date.now() + 15000,
            backgroundRecovery.retryAt(target),
            Date.parse(catalogs.state(key).retryAt ?? '') || 0,
          );
          const current = await catalogs.current(key);
          if (!abort.signal.aborted)
            json({
              ...catalogs.attempt(key, current, 'deferred', retryAt),
              reason: 'connectionCooldown',
              failure: code,
            });
        }
        return true;
      }
      const review = url.searchParams.get('mode') === 'archive';
      if (action === 'talk') {
        if (!target || !supportsTalk(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const session = sessions.get(target.group);
        const value = await input(req, talkRequestLimit);
        if (
          session &&
          value?.action === 'start' &&
          (catalogRefresh.reading(session) || otherTalkActive(sessions.values(), session))
        ) {
          throw new DeviceError('cameraBusy', 409);
        }
        json(await talkCommand(session, id, value, abort.signal));
        return true;
      }
      if (
        !target ||
        !(action === 'step' || action === 'control'
          ? target.move
          : action === 'session'
            ? review
              ? target.recordings
              : target.direct
            : action === 'locate'
              ? target.singleSource
              : target.recordings)
      ) {
        throw new DeviceError('unsupported', 404);
      }
      const indexKey = recordingIndexKey(target, revision);
      const catalogState = () => ({
        ...catalogs.state(indexKey),
        catalogScope: createHmac('sha256', groupKey).update(indexKey).digest('hex'),
      });
      // Cache lookups must not run address recovery or acquire a camera lease.
      if (cacheOnly) {
        // Validate this endpoint before reading the disk fallback.
        const cached = cachedCatalog(catalogs.get(indexKey), url.searchParams);
        if (cached.catalogStatus !== 'miss' && !('partial' in cached && cached.partial))
          json({ ...cached, ...catalogState() });
        else {
          const index = await catalogs.current(indexKey);
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision) {
            throw new DeviceError('sessionExpired', 410);
          }
          json({ ...cachedCatalog(index, url.searchParams), ...catalogState() });
        }
        return true;
      }
      const cachedExport = url.searchParams.has('cached');
      if (
        cachedExport &&
        (!prepare ||
          url.searchParams.size !== (exportDuration === null ? 2 : 3) ||
          url.searchParams.get('cached') !== '1')
      ) {
        throw new DeviceError('invalidRequest', 400);
      }
      if (!cachedExport && !(download && !prepare)) await prepareTarget(target, configured);
      if (action === 'control') {
        if (startText !== undefined || url.search || !target.direct) throw new DeviceError('invalidRequest', 400);
        const { tab, owner, release } = (await input(req)) ?? {};
        abort.signal.throwIfAborted();
        if (release !== undefined) {
          const entry = controls.get(target.group);
          if (entry && entry.id === id && entry.tab === tab && entry.owner === owner && entry.ticket === release) {
            clearTimeout(entry.timer);
            controls.delete(target.group);
            entry.trace?.('ticketCancelled');
          }
          json({});
          return true;
        }
        await idleReads.preempt(target.group);
        abort.signal.throwIfAborted();
        await power.load();
        json({ ticket: prepareControl(target, configured, id, { tab, owner }) });
        return true;
      }
      if (action === 'locate') {
        const repair = url.searchParams.get('repair') === 'engine' && [...url.searchParams].length === 1;
        if (url.search && !repair) throw new DeviceError('invalidRequest', 400);
        if (repair && !target.engineSource) throw new DeviceError('unsupported', 404);
        const issue = await addresses.issue();
        if (issue) throw new DeviceError(issue, 409);
        if (
          startText !== undefined ||
          req.headers['transfer-encoding'] ||
          Number(req.headers['content-length'] || 0) !== 0
        ) {
          throw new DeviceError('invalidRequest', 400);
        }
        const deferred = (retryInMs: number) => ({
          status: 'deferred',
          changed: false,
          addressChanged: false,
          retryInMs,
        });
        const remaining = addressAttempts.remaining(target.group);
        if (remaining) {
          json(deferred(remaining));
          return true;
        }
        const result = await exclusive(target, abort.signal, async () => {
          const retryInMs = addressAttempts.reserve(target.group);
          if (retryInMs) return deferred(retryInMs);
          await waitCamera(target.did, configured, abort.signal);
          return locate(target, configured, abort.signal, repair);
        });
        json(result);
        return true;
      }
      const owner = url.searchParams.get('view');
      if (owner !== null && !/^[a-f0-9-]{36}$/.test(owner)) throw new DeviceError('invalidRequest', 400);
      if (action === 'session') {
        if (req.method !== 'GET' || startText !== undefined || !owner) throw new DeviceError('invalidRequest', 405);
        let alive: NodeJS.Timeout | undefined;
        res.once('close', () => clearInterval(alive));
        await startSession(
          target,
          configured,
          id,
          owner,
          abort.signal,
          review,
          (kind, bytes) => writeVideo(res, kind, bytes),
          () => {
            res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
            res.flushHeaders();
            // The gateway ends an answer that stays silent for 65 seconds, and a
            // write is also what reveals a reader that vanished from the network.
            alive = setInterval(() => res.write('\n'), leaseCheckMs).unref();
          },
        );
        return true;
      }
      let active = sessions.get(target.group);
      for (
        let attempt = 0;
        action === 'step' && owner && !active && !shared.has(target.group) && attempt < 10;
        attempt++
      ) {
        await delay(150, undefined, { signal: abort.signal });
        active = sessions.get(target.group);
      }
      const session = active?.id === id && active.owner === owner ? active : undefined;
      if (catalogRefresh.reading(session) && startText !== undefined) {
        throw new DeviceError('cameraBusy', 409);
      }
      if (action === 'step') {
        const body = await input(req);
        if (!body || !directions.has(body.direction)) throw new DeviceError('invalidRequest', 400);
        const sharedSession = owner && shared.get(target.group);
        if (owner && !session && !sharedSession) throw new DeviceError('cameraBusy', 409);
        if (!motorSteps.reserve(target.group)) throw new DeviceError('cameraBusy', 429);
        if (sharedSession) await sharedSession.step(target, owner, abort.signal, body.direction);
        else if (owner)
          await requireArchiveSession(sessions.get(target.group), session, id, owner).command(
            'step',
            { direction: body.direction },
            abort.signal,
          );
        else
          await exclusive(target, abort.signal, async () => {
            await waitCamera(target.did, configured, abort.signal);
            await runTool(target, 'step', { direction: body.direction }, abort.signal);
          });
        json({ sent: true });
        return true;
      }

      await serveArchive(
        {
          req,
          res,
          url,
          abort,
          id,
          name: name!,
          target,
          configured,
          revision,
          owner,
          session,
          startText,
          download,
          prepare,
          exportDuration,
          cachedExport,
          scanFour,
          longNative,
          indexKey,
        },
        reply,
      );
    } catch (error) {
      const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
      rememberError(error, abort.signal, resolved, action, id);
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        if (reply.output) reply.output.end(code);
        else res.end();
      } else if (!res.destroyed && !res.writableEnded)
        json({ error: code }, error instanceof DeviceError ? error.status : 502);
    }
    return true;
  }

  // A recordings page holds its camera for as long as this call is pending.
  async function holdArchive(id: string, owner: string, signal: AbortSignal, onReady: () => void) {
    let target: CameraTarget | null = null;
    try {
      const { sources: configured, issue } = await cameraInventory();
      if (issue === 'unverifiedBuild') throw new DeviceError(issue, 503);
      target = targetFor(configured.get([...configured.keys()].find(name => cameraId(name) === id)!));
      if (!target?.recordings) throw new DeviceError('unsupported', 404);
      await prepareTarget(target, configured);
      signal.throwIfAborted();
      await startSession(target, configured, id, owner, signal, true, undefined, onReady);
    } catch (error) {
      rememberError(error, signal, target, 'session', id);
      throw error;
    }
  }

  async function streamLive(
    id: string,
    owner: string,
    signal: AbortSignal,
    onLive: Receiver,
    ticket: string | null,
    dual: boolean,
    tab: string | null,
    liveQuality?: string,
  ) {
    let recording: ReturnType<typeof recordingRoutes.attachRecordingSource> | undefined;
    let target: CameraTarget | null = null;
    let firstFragmentAt: number | undefined,
      lastFragmentAt: number | undefined,
      fragments = 0;
    const startedAt = performance.now();
    const observe: Receiver = (kind, bytes) => {
      const result = onLive(kind, bytes);
      if (kind === 'M' && bytes.toString('ascii', 4, 8) === 'moof') {
        lastFragmentAt = performance.now();
        firstFragmentAt ??= lastFragmentAt;
        fragments++;
      }
      return result;
    };
    try {
      const { sources: configured, issue, revision } = await cameraInventory();
      if (issue === 'unverifiedBuild') throw new DeviceError(issue, 503);
      const name = [...configured.keys()].find(name => cameraId(name) === id);
      target = targetFor(configured.get(name!));
      if (!target?.direct) throw new DeviceError('unsupported', 404);
      if (liveQuality && !hasLiveQuality(target)) throw new DeviceError('unsupported', 404);
      await prepareTarget(target, configured);
      signal.throwIfAborted();
      let display = observe;
      if (tab && recordingRoutes.liveRecordingAllowed(target, id)) {
        const source = recordingRoutes.attachRecordingSource(id, owner, tab, signal, revision);
        recording = source;
        display = (kind, bytes) => {
          const info = source.receive(kind, bytes);
          if (info) onLive('G', Buffer.from(JSON.stringify(info)));
          return observe(kind, bytes);
        };
      }
      if (dual) {
        if (ticket || !sharedPair(configured, target)) throw new DeviceError('unsupported', 404);
        await sharedStream(target, configured, owner, tab, signal, display, liveQuality);
      } else
        await startSession(target, configured, id, owner, signal, false, display, undefined, {
          ticket,
          tab,
          revision,
          recordingSource: recording?.source,
          liveQuality,
        });
    } catch (error) {
      const media = fragments
        ? {
            fragments,
            firstFragmentMs: Math.round(firstFragmentAt! - startedAt),
            mediaSpanMs: Math.round(lastFragmentAt! - firstFragmentAt!),
            lastFragmentAgoMs: Math.round(performance.now() - lastFragmentAt!),
          }
        : undefined;
      rememberError(error, signal, target, dual ? 'sharedLive' : 'live', id, media);
      throw error;
    } finally {
      recording?.close();
    }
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
      directChannels: [...sources.values()].filter(supportsDirect).length,
      liveClients: live.size,
      recentSignInFailure: recentErrors.findLast(error => error.code === 'profileSignIn')?.at ?? null,
      recentErrors: [...recentErrors],
      ...(traceHandoffs && { handoffs }),
    };
  }

  async function drain() {
    recordingRoutes.closeCaptures('serviceStopping');
    const saving = recordings?.drain();
    archives.close();
    const warming = idleReads.close();
    const closingCatalogs = catalogs.close();
    const closingEvents = events.close();
    for (const reservation of controls.values()) clearTimeout(reservation.timer);
    controls.clear();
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
    holdLive,
    holdArchive,
    streamLive,
    recordEngineStream: recordingRoutes.recordEngineStream,
    identities,
    capabilities,
    health,
    drain,
  };
}

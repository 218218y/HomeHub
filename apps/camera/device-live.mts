// Pages that watch or review a camera: through the engine, on the camera's own connection, or two lenses together.
import { setTimeout as delay } from 'node:timers/promises';
import { supportsTalk } from './camera-talk.mts';
import { hasLiveQuality, type createCameraPower } from './camera-power.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import type { CameraAddressing } from './device-addressing.mts';
import type { createCatalogRefresh } from './device-catalog-refresh.mts';
import type { RememberError } from './device-failures.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import type { CameraOccupancy, Trace } from './device-occupancy.mts';
import { DeviceError } from './device-protocol.mts';
import type { createRecordingRoutes } from './device-recording-routes.mts';
import { targetFor } from './device-request.mts';
import { bindDeviceSession, type ViewingSession } from './device-session.mts';
import { startTool } from './device-tool.mts';
import type { idleCatalog } from './idle-catalog.mts';
import { waitForNativeRelease } from './native-camera-leases.mts';
import { createSharedLive } from './shared-live.mts';

type Sources = Inventory['sources'];
type Receiver = (kind: string, bytes: Buffer) => unknown;
interface SessionStart {
  ticket?: string | null;
  tab?: string | null;
  revision?: string | undefined;
  recordingSource?: { generation: string } | undefined;
  liveQuality?: string | undefined;
}
interface Viewing {
  target: CameraTarget;
  id: string;
  owner: string;
  signal: AbortSignal;
  review: boolean;
  onLive: Receiver | undefined;
  onReady: (() => void) | undefined;
  trace: Trace | undefined;
  start: SessionStart;
}
interface LiveSessionsOptions {
  occupancy: CameraOccupancy;
  addressing: CameraAddressing;
  power: ReturnType<typeof createCameraPower>;
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  catalogRefresh: Pick<ReturnType<typeof createCatalogRefresh>, 'liveCatalogAllowed'>;
  recordingRoutes: Pick<ReturnType<typeof createRecordingRoutes>, 'liveRecordingAllowed' | 'attachRecordingSource'>;
  rememberError: RememberError;
  cameraId: (name: string) => string;
}
export type LiveSessions = ReturnType<typeof createLiveSessions>;

// Both lenses of one device, on one account, can share one connection.
export function sharedPair(configured: Sources, target: CameraTarget) {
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

export function createLiveSessions({
  occupancy: { busy, sessions, live, controls, shared, beginHandoff, waitCamera, exclusive },
  addressing: { addresses, projecting, prepareTarget, projectAddress, relocate, settleAddress },
  power,
  idleReads,
  backgroundRecovery,
  catalogRefresh,
  recordingRoutes,
  rememberError,
  cameraId,
}: LiveSessionsOptions) {
  // One opening of the camera's own connection, held until it ends. It returns the
  // failure of a camera that never answered, so the caller may try again.
  async function openViewing({
    target,
    id,
    owner,
    signal,
    review,
    onLive,
    onReady,
    trace,
    start: { tab, revision, recordingSource, liveQuality },
  }: Viewing): Promise<Error | undefined> {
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
    start: SessionStart = {},
  ) {
    await exclusive(
      target,
      signal,
      async trace => {
        await waitCamera(target.did, configured, signal, trace);
        signal.throwIfAborted();
        const run = () => openViewing({ target, id, owner, signal, review, onLive, onReady, trace, start });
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
      { owner, review, ticket: start.ticket, id, tab: start.tab },
    );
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
    if (target && !projecting(target.group) && !(await settleAddress(target, configured)))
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
        await projectAddress(target, configured, host, source.host);
      }
      trace?.('go2rtcProxyLeaseGranted');
      return release;
    } catch (error) {
      release();
      if (error instanceof DeviceError) throw error;
      throw new DeviceError('cameraUnavailable');
    }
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

  return { startSession, holdLive, holdArchive, streamLive };
}

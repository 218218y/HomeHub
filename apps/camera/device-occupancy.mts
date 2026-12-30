// Who holds each physical camera now: a native worker, pages that watch through the engine, or a page that was
// promised the camera next. Every operation that opens a camera passes `exclusive`, except the list of recordings,
// which is read beside a live picture (`recording-list-reader.mts`).
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { EngineStreams } from './camera-addresses.mts';
import type { createCameraPower } from './camera-power.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import type { CameraTarget, Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { viewId } from './device-request.mts';
import type { ViewingSession } from './device-session.mts';
import type { idleCatalog } from './idle-catalog.mts';
import { nativeCameraLeases, type NativeSessionOwner } from './native-camera-leases.mts';
import type { createSharedLive } from './shared-live.mts';

type Sources = Inventory['sources'];
export type Trace = (stage: string, counts?: object) => void;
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
interface Handoff {
  correlation: string;
  direction: string;
  events: object[];
}
export type ReadEngineStreams = (options?: { signal?: AbortSignal }) => Promise<EngineStreams | null>;
export type CameraOccupancy = ReturnType<typeof createCameraOccupancy>;

export function engineUsesCamera(did: string, configured: Sources, state: EngineStreams | null) {
  return Object.entries(state ?? {}).some(
    ([name, stream]) =>
      configured.get(name)?.did === did &&
      (stream!.consumers?.length ||
        stream!.producers?.some(producer => Object.keys(producer).some(key => key !== 'url'))),
  );
}

export function createCameraOccupancy({
  power,
  idleReads,
  backgroundRecovery,
  readEngineStreams,
}: {
  power: ReturnType<typeof createCameraPower>;
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  readEngineStreams: ReadEngineStreams;
}) {
  const busy = nativeCameraLeases();
  const sessions = new Map<string, ViewingSession>();
  const live = new Map<symbol, LiveInterest>();
  const controls = new Map<string, Reservation>();
  const shared = new Map<string, SharedGroup>();
  const traceHandoffs = process.env.CAMERA_HANDOFF_DIAGNOSTICS === '1';
  const handoffs: Handoff[] = [];

  function liveFor(did: string, configured: Sources) {
    for (const interests of live.values()) {
      if (interests.did === did || (!interests.did && configured.get(interests.name)?.did === did)) return true;
    }
    return false;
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

  async function exclusive<T>(
    target: CameraTarget,
    signal: AbortSignal,
    task: (trace?: Trace) => Promise<T>,
    session?: NativeSessionOwner,
    warming = false,
  ) {
    await power.load();
    power.assertPowered(target);
    // A live picture leaves the list of recordings alone. Everything else waits until it was put aside.
    const watching = session !== undefined && !session.review;
    if (!warming) void idleReads.preempt(target.group, watching ? 'fastVideo' : undefined);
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
      if (!warming && !watching) await idleReads.preempt(target.group);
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

  function releaseControl(
    target: CameraTarget,
    id: string,
    { tab, owner, ticket }: { tab: unknown; owner: unknown; ticket: unknown },
  ) {
    const entry = controls.get(target.group);
    if (entry && entry.id === id && entry.tab === tab && entry.owner === owner && entry.ticket === ticket) {
      clearTimeout(entry.timer);
      controls.delete(target.group);
      entry.trace?.('ticketCancelled');
    }
  }

  function closeControls() {
    for (const reservation of controls.values()) clearTimeout(reservation.timer);
    controls.clear();
  }

  return {
    busy,
    sessions,
    live,
    controls,
    shared,
    liveFor,
    beginHandoff,
    waitCamera,
    exclusive,
    prepareControl,
    releaseControl,
    closeControls,
    handoffs: () => (traceHandoffs ? handoffs : undefined),
  };
}

import type { Angle } from './angle-rules.mts';
import { connectDeviceSession, movementMs, type StartedWorker } from './device-session.mts';
import { DeviceError, errorStatuses, workerErrors } from './device-protocol.mts';

interface Lens {
  lens: string;
}
type Finish = (error?: Error | null) => void;
interface Watcher extends Lens {
  id: number;
  owner: string;
  tab: string | null | undefined;
  live: (kind: string, bytes: Buffer) => unknown;
  liveQuality: string | undefined;
  finish: Finish;
  timer?: NodeJS.Timeout;
  attached?: boolean;
  ready?: boolean;
}

function workerFailure(bytes: Buffer) {
  const issue = bytes.toString('ascii');
  return workerErrors.has(issue) ? new DeviceError(issue, errorStatuses[issue]) : new DeviceError('cameraUnavailable');
}

export function createSharedLive(
  open: (signal: AbortSignal) => Promise<StartedWorker>,
  empty: (failure: Error | null | undefined) => void,
) {
  const controller = new AbortController();
  const watchers = new Map<string, Watcher>();
  const requests = new Map<number, { finish: (error?: Error | null, reply?: string) => void; moving: boolean }>();
  let sequence = 0;
  let pipe: ReturnType<typeof connectDeviceSession> | undefined;
  let ready = false;
  let stopped: Error | undefined;
  let terminalLaneFailure: Error | undefined;

  function stop() {
    controller.abort();
    pipe?.stop();
  }

  const closed = (async () => {
    let failure: Error | null | undefined;
    try {
      const { worker, done } = await open(controller.signal);
      pipe = connectDeviceSession(worker, (kind, id, bytes) => {
        if (!ready) {
          if (kind !== 'J' || id !== 0 || bytes.toString('ascii') !== '1') throw new DeviceError('cameraUnavailable');
          ready = true;
          for (const watcher of watchers.values()) attach(watcher);
          return;
        }
        const request = requests.get(id);
        if (request) {
          if (kind === 'J') request.finish(null, bytes.toString());
          else request.finish(workerFailure(bytes));
          return;
        }
        const watcher = [...watchers.values()].find(entry => entry.id === id);
        if (!watcher) return;
        if (kind === 'E') {
          const error = workerFailure(bytes);
          if (watchers.size === 1) terminalLaneFailure = error;
          watcher.finish(error);
          return;
        }
        try {
          watcher.live(kind, bytes);
          if (!watcher.ready && kind === 'M' && bytes.toString('ascii', 4, 8) === 'moof') {
            watcher.ready = true;
            clearTimeout(watcher.timer);
          }
        } catch (error) {
          watcher.finish(error as Error);
        }
      });
      if (controller.signal.aborted) pipe.stop();
      const drained = pipe.drained.catch(error => {
        stop();
        return error;
      });
      const [ended, streamError] = await Promise.all([done, drained]);
      failure = ended ?? streamError;
    } catch (error) {
      failure = error as Error;
    } finally {
      const unexpected = terminalLaneFailure ?? (!controller.signal.aborted ? failure : undefined);
      stopped = failure ?? new DeviceError('cameraUnavailable');
      stop();
      for (const watcher of watchers.values()) watcher.finish(stopped);
      for (const request of requests.values()) request.finish(stopped);
      empty(unexpected);
    }
  })();

  function attach(watcher: Watcher) {
    if (watcher.attached || controller.signal.aborted) return;
    watcher.attached = true;
    pipe!.command('attach', { lens: watcher.lens, liveQuality: watcher.liveQuality }, watcher.id);
  }

  function watch(
    target: Lens,
    owner: string,
    signal: AbortSignal,
    live: Watcher['live'],
    tab?: string | null,
    liveQuality?: string,
  ) {
    if (stopped || controller.signal.aborted) throw stopped ?? new DeviceError('cameraBusy', 409);
    if (watchers.has(target.lens)) throw new DeviceError('cameraInUse', 409);
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const watcher: Watcher = {
      id: ++sequence,
      lens: target.lens,
      owner,
      tab,
      live,
      liveQuality,
      finish(error) {
        if (!watchers.delete(target.lens)) return;
        clearTimeout(watcher.timer);
        signal.removeEventListener('abort', abort);
        if (!watchers.size) stop();
        else if (watcher.attached && !controller.signal.aborted)
          pipe!.command('detach', { lens: target.lens }, watcher.id);
        if (error) reject(error);
        else resolve();
      },
    };
    const abort = () => watcher.finish();
    watchers.set(target.lens, watcher);
    watcher.timer = setTimeout(() => watcher.finish(new DeviceError('initialFrameTimeout', 504)), 22000).unref();
    signal.addEventListener('abort', abort, { once: true });
    if (ready) attach(watcher);
    return promise;
  }

  function command(
    target: Lens,
    owner: string,
    signal: AbortSignal,
    operation: 'sharedStep' | 'sharedAngle' | 'sharedQuality',
    fields: object,
    tab?: string,
  ) {
    const watcher = watchers.get(target.lens);
    if (
      !watcher?.ready ||
      watcher.owner !== owner ||
      (operation === 'sharedQuality' ? watcher.tab !== tab : target.lens !== '0') ||
      controller.signal.aborted
    ) {
      throw new DeviceError('cameraInUse', 409);
    }
    // A newer command replaces a movement that is still on its way.
    if ([...requests.values()].some(request => !request.moving)) throw new DeviceError('cameraBusy', 429);
    signal.throwIfAborted();
    const moving = operation === 'sharedAngle';
    const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
    const id = ++sequence;
    const abort = () => finish(new DeviceError('timedOut', 504));
    const timer = setTimeout(abort, moving ? movementMs : 4500).unref();
    function finish(error?: Error | null, reply?: string) {
      clearTimeout(timer);
      requests.delete(id);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(reply);
    }
    requests.set(id, { finish, moving });
    signal.addEventListener('abort', abort, { once: true });
    pipe!.command(operation, { lens: target.lens, ...fields }, id);
    return promise;
  }

  const step = (target: Lens, owner: string, signal: AbortSignal, direction: string) =>
    command(target, owner, signal, 'sharedStep', { direction });
  /** Moves the motor lens to an angle, or only asks where it looks now. */
  const angle = async (target: Lens, owner: string, signal: AbortSignal, wanted?: Angle): Promise<unknown> =>
    JSON.parse((await command(target, owner, signal, 'sharedAngle', { target: wanted })) ?? '');
  let qualityTail: Promise<unknown> = Promise.resolve();
  const queuedQuality = new Set<Watcher>();
  async function quality(target: Lens, owner: string, tab: string, signal: AbortSignal, liveQuality: string) {
    const watcher = watchers.get(target.lens);
    if (!watcher?.ready || watcher.owner !== owner || watcher.tab !== tab || controller.signal.aborted) {
      throw new DeviceError('cameraInUse', 409);
    }
    if (queuedQuality.has(watcher)) throw new DeviceError('cameraBusy', 429);
    queuedQuality.add(watcher);
    // Global quality selection can target both lenses at once. Serialize
    // their updates so the second sees the first lens's current profile.
    const result = qualityTail.then(() => {
      if (watchers.get(target.lens) !== watcher) throw new DeviceError('sessionExpired', 410);
      return command(target, owner, signal, 'sharedQuality', { liveQuality }, tab);
    });
    qualityTail = result.catch(() => {});
    try {
      return await result;
    } finally {
      queuedQuality.delete(watcher);
    }
  }
  return {
    watch,
    step,
    angle,
    quality,
    closed,
    get stopping() {
      return controller.signal.aborted;
    },
    ownedByTab: (tab: string) => watchers.size > 0 && [...watchers.values()].every(watcher => watcher.tab === tab),
  };
}

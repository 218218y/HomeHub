import { connectDeviceSession } from './device-session.mjs';
import { DeviceError, errorStatuses, workerErrors } from './device-protocol.mts';

function workerFailure(bytes) {
  const issue = bytes.toString('ascii');
  return workerErrors.has(issue) ? new DeviceError(issue, errorStatuses[issue]) : new DeviceError('cameraUnavailable');
}

export function createSharedLive(open, empty) {
  const controller = new AbortController();
  const watchers = new Map();
  const requests = new Map();
  let sequence = 0;
  let pipe;
  let ready = false;
  let stopped;
  let terminalLaneFailure;

  function stop() {
    controller.abort();
    pipe?.stop();
  }

  const closed = (async () => {
    let failure;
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
          request.finish(kind === 'J' ? null : workerFailure(bytes));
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
          watcher.finish(error);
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
      failure = error;
    } finally {
      const unexpected = terminalLaneFailure ?? (!controller.signal.aborted ? failure : undefined);
      stopped = failure ?? new DeviceError('cameraUnavailable');
      stop();
      for (const watcher of watchers.values()) watcher.finish(stopped);
      for (const request of requests.values()) request.finish(stopped);
      empty(unexpected);
    }
  })();

  function attach(watcher) {
    if (watcher.attached || controller.signal.aborted) return;
    watcher.attached = true;
    pipe.command('attach', { lens: watcher.lens, liveQuality: watcher.liveQuality }, watcher.id);
  }

  function watch(target, owner, signal, live, tab, liveQuality) {
    if (stopped || controller.signal.aborted) throw stopped ?? new DeviceError('cameraBusy', 409);
    if (watchers.has(target.lens)) throw new DeviceError('cameraInUse', 409);
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers();
    const watcher = {
      id: ++sequence,
      lens: target.lens,
      owner,
      tab,
      signal,
      live,
      liveQuality,
      finish(error) {
        if (!watchers.delete(target.lens)) return;
        clearTimeout(watcher.timer);
        signal.removeEventListener('abort', abort);
        if (!watchers.size) stop();
        else if (watcher.attached && !controller.signal.aborted)
          pipe.command('detach', { lens: target.lens }, watcher.id);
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

  function command(target, owner, signal, operation, fields, tab) {
    const watcher = watchers.get(target.lens);
    if (
      !watcher?.ready ||
      watcher.owner !== owner ||
      (operation === 'sharedStep' ? target.lens !== '0' : watcher.tab !== tab) ||
      controller.signal.aborted
    ) {
      throw new DeviceError('cameraInUse', 409);
    }
    if (requests.size) throw new DeviceError('cameraBusy', 429);
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers();
    const id = ++sequence;
    const abort = () => finish(new DeviceError('timedOut', 504));
    const timer = setTimeout(abort, 4500).unref();
    function finish(error) {
      clearTimeout(timer);
      requests.delete(id);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    requests.set(id, { finish });
    signal.addEventListener('abort', abort, { once: true });
    pipe.command(operation, { lens: target.lens, ...fields }, id);
    return promise;
  }

  const step = (target, owner, signal, direction) => command(target, owner, signal, 'sharedStep', { direction });
  let qualityTail = Promise.resolve();
  const queuedQuality = new Set();
  async function quality(target, owner, tab, signal, liveQuality) {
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
    quality,
    closed,
    get stopping() {
      return controller.signal.aborted;
    },
    ownedByTab: tab => watchers.size > 0 && [...watchers.values()].every(watcher => watcher.tab === tab),
  };
}

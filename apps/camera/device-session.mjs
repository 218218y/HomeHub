import { DeviceError, errorStatuses, workerErrors } from './device-protocol.mts';

const maxPacket = 4 * 1024 * 1024;

export function connectDeviceSession(worker, receive) {
  let counter = 0;
  const drained = (async () => {
    let pending = Buffer.alloc(0);
    for await (const chunk of worker.stdout) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 9) {
        const length = pending.readUInt32BE(5);
        if (length > maxPacket) throw new DeviceError('cameraUnavailable');
        if (pending.length < length + 9) break;
        const result = receive(String.fromCharCode(pending[0]), pending.readUInt32BE(1), pending.subarray(9, length + 9));
        pending = pending.subarray(length + 9);
        if (result) await result;
      }
    }
    if (pending.length) throw new DeviceError('cameraUnavailable');
  })();
  return {
    drained,
    command(operation, fields = {}, id = ++counter) {
      worker.stdin.write(JSON.stringify({ id, operation, ...fields }) + '\n');
      return id;
    },
    stop: worker.stopCameraTool ?? (() => {
      worker.stdin.end();
      const deadline = setTimeout(() => worker.kill(), 1700).unref();
      worker.once('close', () => clearTimeout(deadline));
    }),
  };
}

// Own the pipe, command deadlines and cancellation acknowledgement for both
// browser-owned sessions and one-shot archive playback.
export function bindDeviceSession({ worker, done }, { signal, review, keepIdle = true, onLive, openTimeout = 18000, catalogTimeout = 48000 }) {
  const opened = Promise.withResolvers();
  void opened.promise.catch(() => {});
  const receiving = new AbortController();
  const requests = new Map();
  let stopping = false;
  let openFailure;
  let connected = false;
  let liveTransport;
  let archiveFault = false;
  let idleTimer;
  const readyTimer = setTimeout(() => {
    openFailure = new DeviceError(connected ? 'initialFrameTimeout' : 'timedOut', 504);
    stop();
  }, openTimeout).unref();

  function resetIdle() {
    clearTimeout(idleTimer);
    if (review && keepIdle && !stopping) idleTimer = setTimeout(stop, 30000).unref();
  }
  function stop() {
    if (!stopping) {
      stopping = true;
      clearTimeout(readyTimer);
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', stop);
      receiving.abort();
      if (worker.exitCode === null && worker.signalCode === null) transport.stop();
    }
    return closed;
  }
  const transport = connectDeviceSession(worker, (kind, commandId, bytes) => {
    if (commandId) return requests.get(commandId)?.packet(kind, bytes);
    if (stopping) return;
    if (kind === 'R') {
      connected = true;
      if (bytes.length <= 32) liveTransport = bytes.toString('ascii');
      return;
    }
    if (!review) onLive?.(kind, bytes);
    if (kind === (review ? 'J' : 'F')) {
      clearTimeout(readyTimer);
      opened.resolve();
      resetIdle();
    }
  });
  const drained = transport.drained.catch(error => {
    if (!stopping) openFailure = error;
    stop();
  });
  const ended = done.then(error => {
    // A dead producer cannot make further progress against a paused response.
    if (error) receiving.abort();
    return error;
  });
  const closed = Promise.all([ended, drained]).then(([error]) => {
    const failure = openFailure ?? error;
    stop();
    opened.reject(failure ?? new DeviceError('sessionExpired', 410));
    const issue = failure instanceof DeviceError ? failure : new DeviceError('sessionExpired', 410);
    for (const request of requests.values()) request.finish(issue);
    return failure;
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();

  return {
    ready: opened.promise,
    closed,
    stop,
    get closing() { return stopping || signal.aborted; },
    get liveTransport() { return liveTransport; },
    async command(operation, fields, commandSignal, onData) {
      await opened.promise;
      commandSignal.throwIfAborted();
      if (stopping || (archiveFault && (operation === 'catalog' || operation === 'play'))) {
        throw new DeviceError('sessionExpired', 410);
      }
      clearTimeout(idleTimer);
      const id = transport.command(operation, fields);
      const { promise, resolve, reject } = Promise.withResolvers();
      const sink = new AbortController();
      const pipeSignal = AbortSignal.any([sink.signal, receiving.signal, commandSignal]);
      let cancelling;
      const finish = (error, value) => {
        clearTimeout(timeout);
        requests.delete(id);
        commandSignal.removeEventListener('abort', abort);
        resetIdle();
        if (cancelling ?? error) reject(cancelling ?? error);
        else resolve(value);
      };
      const cancel = error => {
        if (cancelling || !requests.has(id)) return;
        sink.abort();
        if (operation !== 'play') {
          if (operation === 'catalog') {
            // Late RDT data cannot be assigned to a different SD operation.
            // Only a review worker may be stopped by a catalogue deadline.
            archiveFault = true;
            if (review) stop();
          }
          return finish(error);
        }
        cancelling = error;
        clearTimeout(timeout);
        if (!stopping) {
          transport.command('cancel', {}, id);
          timeout = setTimeout(stop, 5200).unref();
        }
      };
      const abort = () => cancel(new DeviceError('timedOut', 504));
      const tail = fields.following?.at(-1);
      const window = tail ? tail.start + tail.duration - fields.start : fields.duration;
      let timeout = setTimeout(abort, operation === 'play' ? (window + 25) * 1000
        : operation === 'catalog' ? catalogTimeout : 4500).unref();
      commandSignal.addEventListener('abort', abort, { once: true });
      requests.set(id, { finish, packet(kind, bytes) {
        try {
          if (cancelling) {
            if (kind === 'E' || kind === 'X') finish(cancelling);
          } else if (kind === 'J') finish(null, JSON.parse(bytes));
          else if (kind === 'X') {
            if (!bytes.length) finish(null);
            else {
              const next = bytes.toString('latin1');
              if (!/^[1-9]\d{0,9}$/.test(next) || Number(next) > 0xffffffff) finish(new DeviceError('clipIncomplete'));
              else finish(null, Number(next));
            }
          } else if (kind === 'E') {
            const issue = bytes.toString('ascii');
            const code = workerErrors.has(issue) ? issue : 'cameraUnavailable';
            finish(new DeviceError(code, errorStatuses[code]));
          } else {
            return onData?.(kind, bytes, pipeSignal)?.catch?.(cancel);
          }
        } catch (error) { cancel(error); }
      } });
      if (commandSignal.aborted) abort();
      return promise;
    },
  };
}

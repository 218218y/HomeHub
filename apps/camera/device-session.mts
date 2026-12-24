import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { TalkSession } from './camera-talk.mts';
import { DeviceError, errorStatuses, workerCleanupMs, workerErrors } from './device-protocol.mts';

const maxPacket = 4 * 1024 * 1024;

type SessionWorker = Pick<
  ChildProcessWithoutNullStreams,
  'stdin' | 'stdout' | 'exitCode' | 'signalCode' | 'kill' | 'once'
> & { stopCameraTool?: () => void };
export interface StartedWorker {
  worker: SessionWorker;
  done: Promise<Error | null>;
}
interface SessionOptions {
  signal: AbortSignal;
  review?: boolean;
  keepIdle?: boolean;
  onLive?: ((kind: string, bytes: Buffer) => unknown) | undefined;
  openTimeout?: number;
  catalogTimeout?: number;
}
// A command may carry more fields. These decide how long a playback may take.
interface CommandFields {
  start?: number;
  duration?: number;
  following?: { start: number; duration: number }[];
}
interface PendingRequest {
  finish: (error: unknown, value?: unknown) => void;
  packet: (kind: string, bytes: Buffer) => unknown;
}
export type DeviceSession = ReturnType<typeof bindDeviceSession>;
// The session of a page that watches one camera, with what the device service knows about its viewer.
export interface ViewingSession extends DeviceSession, Pick<TalkSession, 'talkTurn'> {
  id: string;
  owner: string;
  tab: string | null | undefined;
  revision: string | undefined;
  talk: boolean | undefined;
  talkPCMA: boolean | undefined;
  recordingSource: { generation: string } | undefined;
  catalogueSource: { firstMediaAt?: number } | undefined;
  archiveSpeed?: number;
  archiveInterrupted?: boolean;
}

export function connectDeviceSession(
  worker: SessionWorker,
  receive: (kind: string, id: number, bytes: Buffer) => unknown,
) {
  let counter = 0;
  const drained = (async () => {
    // The worker's 9-byte header and payload may span any number of reads.
    // Allocate only once for a split payload; keep complete packets zero-copy.
    const header = Buffer.alloc(9);
    let headerBytes = 0,
      length = 0,
      payload: Buffer | undefined,
      filled = 0;
    for await (const chunk of worker.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        if (headerBytes < header.length) {
          const count = Math.min(header.length - headerBytes, chunk.length - offset);
          chunk.copy(header, headerBytes, offset, offset + count);
          headerBytes += count;
          offset += count;
          if (headerBytes < header.length) break;
          length = header.readUInt32BE(5);
          if (length > maxPacket) throw new DeviceError('cameraUnavailable');
        }
        let bytes: Buffer;
        if (!payload && length <= chunk.length - offset) {
          bytes = chunk.subarray(offset, offset + length);
          offset += length;
        } else {
          payload ??= Buffer.allocUnsafe(length);
          const count = Math.min(length - filled, chunk.length - offset);
          chunk.copy(payload, filled, offset, offset + count);
          filled += count;
          offset += count;
          if (filled < length) break;
          bytes = payload;
        }
        const kind = String.fromCharCode(header[0]!),
          id = header.readUInt32BE(1);
        headerBytes = filled = 0;
        payload = undefined;
        const result = receive(kind, id, bytes);
        if (result) await result;
      }
    }
    if (headerBytes) throw new DeviceError('cameraUnavailable');
  })();
  return {
    drained,
    command(operation: string, fields: object = {}, id = ++counter) {
      worker.stdin.write(JSON.stringify({ id, operation, ...fields }) + '\n');
      return id;
    },
    stop:
      worker.stopCameraTool ??
      (() => {
        worker.stdin.end();
        const deadline = setTimeout(() => worker.kill(), workerCleanupMs).unref();
        worker.once('close', () => clearTimeout(deadline));
      }),
  };
}

// Own the pipe, command deadlines and cancellation acknowledgement for both
// browser-owned sessions and one-shot archive playback.
export function bindDeviceSession(
  { worker, done }: StartedWorker,
  { signal, review, keepIdle = true, onLive, openTimeout = 18000, catalogTimeout = 48000 }: SessionOptions,
) {
  const opened = Promise.withResolvers<void>();
  void opened.promise.catch(() => {});
  const receiving = new AbortController();
  const requests = new Map<number, PendingRequest>();
  let stopping = false;
  let openFailure: Error | undefined;
  let connected = false;
  let liveTransport: string | undefined;
  let archiveFault = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const readyTimer = setTimeout(() => {
    openFailure = new DeviceError(connected ? 'initialFrameTimeout' : 'timedOut', 504);
    void stop();
  }, openTimeout).unref();

  function resetIdle() {
    clearTimeout(idleTimer);
    if (review && keepIdle && !stopping) idleTimer = setTimeout(stop, 30000).unref();
  }
  function stop(): Promise<Error | null> {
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
    if (!review && kind === 'E') {
      const issue = bytes.toString('ascii');
      const code = workerErrors.has(issue) ? issue : 'cameraUnavailable';
      openFailure = new DeviceError(code, errorStatuses[code]);
      void stop();
      return;
    }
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
    void stop();
  });
  const ended = done.then(error => {
    // A dead producer cannot make further progress against a paused response.
    if (error) receiving.abort();
    return error;
  });
  const closed: Promise<Error | null> = Promise.all([ended, drained]).then(([error]) => {
    const failure = openFailure ?? error;
    void stop();
    opened.reject(failure ?? new DeviceError('sessionExpired', 410));
    const issue = failure instanceof DeviceError ? failure : new DeviceError('sessionExpired', 410);
    for (const request of requests.values()) request.finish(issue);
    return failure;
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) void stop();

  return {
    ready: opened.promise,
    closed,
    stop,
    get closing() {
      return stopping || signal.aborted;
    },
    get liveTransport() {
      return liveTransport;
    },
    async command<T = unknown>(
      operation: string,
      fields: object,
      commandSignal: AbortSignal,
      onData?: (kind: string, bytes: Buffer, signal: AbortSignal) => Promise<unknown> | undefined,
    ): Promise<T> {
      await opened.promise;
      commandSignal.throwIfAborted();
      if (stopping || (archiveFault && (operation === 'catalog' || operation === 'play'))) {
        throw new DeviceError('sessionExpired', 410);
      }
      clearTimeout(idleTimer);
      const id = transport.command(operation, fields);
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      const sink = new AbortController();
      const pipeSignal = AbortSignal.any([sink.signal, receiving.signal, commandSignal]);
      let cancelling: unknown;
      const finish = (error: unknown, value?: unknown) => {
        clearTimeout(timeout);
        requests.delete(id);
        commandSignal.removeEventListener('abort', abort);
        resetIdle();
        if (cancelling ?? error) reject(cancelling ?? error);
        else resolve(value as T);
      };
      const cancel = (error: unknown) => {
        if (cancelling || !requests.has(id)) return;
        sink.abort();
        if (operation !== 'play') {
          if (operation === 'catalog') {
            // Late RDT data cannot be assigned to a different SD operation.
            // Only a review worker may be stopped by a catalogue deadline.
            archiveFault = true;
            if (review) void stop();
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
      const { start, duration, following }: CommandFields = fields;
      const tail = following?.at(-1);
      const window = tail ? tail.start + tail.duration - start! : duration!;
      let timeout: NodeJS.Timeout = setTimeout(
        abort,
        operation === 'play' ? (window + 25) * 1000 : operation === 'catalog' ? catalogTimeout : 4500,
      ).unref();
      commandSignal.addEventListener('abort', abort, { once: true });
      requests.set(id, {
        finish,
        packet(kind: string, bytes: Buffer) {
          try {
            if (cancelling) {
              if (kind === 'E' || kind === 'X') finish(cancelling);
            } else if (kind === 'J') finish(null, JSON.parse(bytes.toString()));
            else if (kind === 'X') {
              if (!bytes.length) finish(null);
              else {
                const next = bytes.toString('latin1');
                if (!/^[1-9]\d{0,9}$/.test(next) || Number(next) > 0xffffffff)
                  finish(new DeviceError('clipIncomplete'));
                else finish(null, Number(next));
              }
            } else if (kind === 'E') {
              const issue = bytes.toString('ascii');
              const code = workerErrors.has(issue) ? issue : 'cameraUnavailable';
              finish(new DeviceError(code, errorStatuses[code]));
            } else {
              return onData?.(kind, bytes, pipeSignal)?.catch?.(cancel);
            }
          } catch (error) {
            cancel(error);
          }
        },
      });
      if (commandSignal.aborted) abort();
      return promise;
    },
  };
}

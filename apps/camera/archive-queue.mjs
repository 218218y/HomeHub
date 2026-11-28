import { DeviceError } from './device-protocol.mjs';

export function archiveQueue({ perCamera = 3, capacity = 12 } = {}) {
  const groups = new Map();
  let size = 0;
  let closed = false;

  async function run(group, signal, task) {
    signal.throwIfAborted();
    const queue = groups.get(group) ?? [];
    if (closed) throw new DeviceError('cameraUnavailable', 503);
    if (queue.length >= perCamera || size >= capacity) throw new DeviceError('cameraBusy', 429);
    const { promise, resolve, reject } = Promise.withResolvers();
    const job = {
      cancel(reason) {
        signal.removeEventListener('abort', aborted);
        const entry = queue.indexOf(job);
        if (entry <= 0) return;
        queue.splice(entry, 1);
        size--;
        reject(reason);
      },
      async start() {
        signal.removeEventListener('abort', aborted);
        try {
          await Promise.resolve();
          signal.throwIfAborted();
          resolve(await task());
        } catch (error) { reject(error); }
        finally {
          queue.shift();
          size--;
          if (queue.length) void queue[0].start();
          else groups.delete(group);
        }
      },
    };
    const aborted = () => job.cancel(signal.reason);
    groups.set(group, queue);
    size++;
    queue.push(job);
    if (queue.length === 1) void job.start();
    else signal.addEventListener('abort', aborted, { once: true });
    return promise;
  }

  function close() {
    closed = true;
    for (const queue of groups.values()) {
      for (const job of queue.slice(1)) job.cancel(new DeviceError('cameraUnavailable', 503));
    }
  }

  return { get size() { return size; }, run, close };
}

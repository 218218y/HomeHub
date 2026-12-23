import { DeviceError } from './device-protocol.mts';

export function archiveQueue({ perCamera = 3, capacity = 12 } = {}) {
  const groups = new Map();
  let size = 0;
  let closed = false;

  async function run(group, signal, task, { catalogue = false, onPromote } = {}) {
    signal.throwIfAborted();
    const queue = groups.get(group) ?? [];
    if (closed) throw new DeviceError('cameraUnavailable', 503);
    if (queue.length >= perCamera || size >= capacity) throw new DeviceError('cameraBusy', 429);
    const { promise, resolve, reject } = Promise.withResolvers();
    const job = {
      catalogue,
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
        } catch (error) {
          reject(error);
        } finally {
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
    function enqueue() {
      const background = job.catalogue ? -1 : queue.findIndex((next, i) => i > 0 && next.catalogue);
      queue.splice(background < 0 ? queue.length : background, 0, job);
    }
    enqueue();
    if (queue.length === 1) void job.start();
    else signal.addEventListener('abort', aborted, { once: true });
    onPromote?.(() => {
      const position = queue.indexOf(job);
      if (position <= 0 || !job.catalogue) return;
      queue.splice(position, 1);
      job.catalogue = false;
      enqueue();
    });
    return promise;
  }

  function close() {
    closed = true;
    for (const queue of groups.values()) {
      for (const job of queue.slice(1)) job.cancel(new DeviceError('cameraUnavailable', 503));
    }
  }

  return {
    get size() {
      return size;
    },
    has: group => groups.has(group),
    run,
    close,
  };
}

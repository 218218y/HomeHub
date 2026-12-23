import { DeviceError } from './device-protocol.mts';

interface Waiter {
  grant: () => void;
  cancel: () => void;
}

// A slot covers actual worker lifetime, not just the HTTP subscriber lifetime.
// FIFO admission and cancellation avoid polling and a thundering herd of timers.
export function boundedCameraWork(activeLimit: number, waitingLimit: number) {
  let active = 0;
  const waiting: Waiter[] = [];

  function release() {
    active--;
    const next = waiting.shift();
    if (next) {
      active++;
      next.grant();
    }
  }

  async function acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (active < activeLimit) {
      active++;
      return;
    }
    if (waiting.length >= waitingLimit) throw new DeviceError('cameraBusy', 429);
    await new Promise<void>((resolve, reject) => {
      const entry: Waiter = {
        grant() {
          signal.removeEventListener('abort', entry.cancel);
          resolve();
        },
        cancel() {
          const position = waiting.indexOf(entry);
          if (position !== -1) waiting.splice(position, 1);
          signal.removeEventListener('abort', entry.cancel);
          reject(signal.reason);
        },
      };
      waiting.push(entry);
      signal.addEventListener('abort', entry.cancel, { once: true });
    });
  }

  async function run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    await acquire(signal);
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      release();
    }
  }
  return {
    run,
    get active() {
      return active;
    },
    get waiting() {
      return waiting.length;
    },
  };
}

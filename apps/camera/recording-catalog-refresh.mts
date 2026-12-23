import { DeviceError } from './device-protocol.mts';

type Outcome = 'complete' | 'partial' | 'failed';

interface Attempt {
  attemptedAt: number;
  retryAt: number;
  failures: number;
  outcome: Outcome;
  error?: unknown;
}

type ReadOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface Job<T> {
  controller: AbortController;
  promise: Promise<ReadOutcome<T>>;
  subscribers: number;
  cancelWhenUnobserved: boolean;
  foreground: boolean;
  promote?: () => void;
}

function subscribe<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export function recordingCatalogRefresh<T>({
  now = Date.now,
  retryAfter = 15000,
  maxRetry = 120000,
  capacity = 128,
  activeCapacity = 32,
} = {}) {
  const jobs = new Map<string, Job<T>>();
  const attempts = new Map<string, Attempt>();
  let closed = false;

  function remember(key: string, attempt: Attempt) {
    attempts.delete(key);
    attempts.set(key, attempt);
    if (attempts.size > capacity) attempts.delete(attempts.keys().next().value!);
  }

  async function refresh(
    key: string,
    subscriber: AbortSignal,
    options: {
      read: (
        signal: AbortSignal,
        onPromote: (promote: () => void) => void,
      ) => Promise<{ value: T; partial: boolean; observed?: boolean }>;
      fallback: (error: unknown) => T;
      cancelWhenUnobserved: boolean;
      foreground?: boolean;
    },
  ): Promise<T> {
    subscriber.throwIfAborted();
    if (closed) throw new DeviceError('cameraUnavailable', 503);
    let job = jobs.get(key);
    if (job?.controller.signal.aborted) {
      // The previous standalone process still owns its lease until exit.
      await subscribe(
        job.promise.catch(() => {}),
        subscriber,
      );
      return refresh(key, subscriber, options);
    }
    if (!job) {
      const previous = attempts.get(key);
      const attemptedAt = now();
      if (previous && attemptedAt < previous.retryAt && previous.outcome !== 'complete') {
        return options.fallback(previous.error);
      }
      if (jobs.size >= activeCapacity) throw new DeviceError('cameraBusy', 429);
      const controller = new AbortController();
      const current: Job<T> = {
        controller,
        subscribers: 0,
        cancelWhenUnobserved: options.cancelWhenUnobserved,
        foreground: Boolean(options.foreground),
        promise: Promise.resolve()
          .then(async (): Promise<ReadOutcome<T>> => {
            controller.signal.throwIfAborted();
            try {
              const {
                value,
                partial,
                observed = true,
              } = await options.read(controller.signal, promote => {
                current.promote = promote;
                if (current.foreground) promote();
              });
              controller.signal.throwIfAborted();
              if (observed)
                remember(key, {
                  attemptedAt,
                  outcome: partial ? 'partial' : 'complete',
                  failures: 0,
                  retryAt: partial ? now() + retryAfter : 0,
                });
              return { ok: true, value };
            } catch (error) {
              controller.signal.throwIfAborted();
              // Ownership and request conflicts are scoped to the caller, not the card.
              if (error instanceof DeviceError && error.status < 500) throw error;
              const failures = (previous?.failures ?? 0) + 1;
              remember(key, {
                attemptedAt,
                outcome: 'failed',
                failures,
                error,
                retryAt: now() + Math.min(maxRetry, retryAfter * 2 ** Math.min(failures - 1, 8)),
              });
              return { ok: false, error };
            }
          })
          .finally(() => jobs.delete(key)),
      };
      job = current;
      jobs.set(key, job);
    } else if (options.foreground) {
      job.foreground = true;
      job.promote?.();
    }
    job.subscribers++;
    try {
      const outcome = await subscribe(job.promise, subscriber);
      subscriber.throwIfAborted();
      if (closed) throw new DeviceError('cameraUnavailable', 503);
      // Only the native read is shared. Each requester retains its own
      // policy for stale data, errors and user-visible success.
      return outcome.ok ? outcome.value : options.fallback(outcome.error);
    } finally {
      job.subscribers--;
      if (job.cancelWhenUnobserved && !job.subscribers && jobs.get(key) === job) job.controller.abort();
    }
  }

  return {
    refresh,
    state(key: string) {
      const attempt = attempts.get(key);
      return {
        refreshing: jobs.has(key),
        attemptedAt: attempt ? new Date(attempt.attemptedAt).toISOString() : null,
        lastRefresh: attempt?.outcome ?? null,
        retryAt: attempt?.retryAt ? new Date(attempt.retryAt).toISOString() : null,
      };
    },
    close() {
      closed = true;
      for (const job of jobs.values()) job.controller.abort(new DeviceError('cameraUnavailable', 503));
      attempts.clear();
      return Promise.allSettled([...jobs.values()].map(job => job.promise)).then(() => {});
    },
  };
}

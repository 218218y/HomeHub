// Framework-independent polling lifecycle. A timed-out read cannot become current
// later, and another poll is not started until the previous read really settles.
export type Reading<T> =
  | { freshness: 'loading'; value?: undefined; checkedAt?: undefined }
  | { freshness: 'unavailable'; value?: undefined; checkedAt?: undefined }
  | { freshness: 'current' | 'refreshing' | 'stale'; value: T; checkedAt: number };
export type Reader<T> = (signal: AbortSignal) => Promise<T>;
export type PollObservation<T> = { read: Reader<T>; scope: unknown; reading: Reading<T> };

export function readingFor<T>(
  observation: PollObservation<T> | undefined,
  read: Reader<T>,
  scope: unknown,
): Reading<T> {
  if (!observation || !Object.is(observation.scope, scope)) return { freshness: 'loading' };
  if (observation.read === read) return observation.reading;
  // A deliberate change of reader invalidates control authority, but is not
  // evidence of a network failure. Keep the last display value while refreshing.
  return observation.reading.checkedAt === undefined
    ? { freshness: 'loading' }
    : { ...observation.reading, freshness: 'refreshing' };
}

export function failedReading<T>(previous: Reading<T>): Reading<T> {
  return previous.checkedAt === undefined ? { freshness: 'unavailable' } : { ...previous, freshness: 'stale' };
}

export function startPolling<T>(
  read: Reader<T>,
  interval: number,
  timeout: number,
  publish: (update: (previous: Reading<T>) => Reading<T>) => void,
): () => void {
  if (!Number.isFinite(interval) || interval <= 0 || !Number.isFinite(timeout) || timeout <= 0)
    throw new Error('Invalid polling interval');
  const stop = new AbortController();
  let next: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    if (stop.signal.aborted) return;
    const deadline = new AbortController();
    const signal = AbortSignal.any([stop.signal, deadline.signal]);
    const expired = () => {
      deadline.abort();
      if (!stop.signal.aborted) publish(failedReading);
    };
    const timer = setTimeout(expired, timeout);
    const clearDeadline = () => clearTimeout(timer);
    stop.signal.addEventListener('abort', clearDeadline, { once: true });
    try {
      const value = await read(signal);
      if (!signal.aborted) publish(() => ({ freshness: 'current', value, checkedAt: Date.now() }));
    } catch {
      if (!signal.aborted) publish(failedReading);
    } finally {
      clearDeadline();
      stop.signal.removeEventListener('abort', clearDeadline);
      if (!stop.signal.aborted) next = setTimeout(refresh, interval);
    }
  }
  void refresh();
  return () => {
    stop.abort();
    clearTimeout(next);
  };
}

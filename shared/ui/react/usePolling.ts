import { useEffect, useState } from 'react';

export type Reading<T> =
  | { freshness: 'loading'; value?: undefined; checkedAt?: undefined }
  | { freshness: 'unavailable'; value?: undefined; checkedAt?: undefined }
  | { freshness: 'current' | 'stale'; value: T; checkedAt: number };

export function usePolling<T>(
  read: (signal: AbortSignal) => Promise<T>, interval: number, timeout = 4500,
): Reading<T> {
  const [reading, setReading] = useState<Reading<T>>({ freshness: 'loading' });
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const value = await read(AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]));
        if (!stop.signal.aborted) setReading({ freshness: 'current', value, checkedAt: Date.now() });
      } catch {
        if (!stop.signal.aborted) {
          setReading(previous => previous.checkedAt === undefined
            ? { freshness: 'unavailable' }
            : { ...previous, freshness: 'stale' });
        }
      } finally {
        if (!stop.signal.aborted) timer = setTimeout(refresh, interval);
      }
    }
    void refresh();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [read, interval, timeout]);
  return reading;
}

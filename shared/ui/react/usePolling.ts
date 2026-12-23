import { useEffect, useState } from 'react';
import { readingFor, startPolling, type PollObservation, type Reading, type Reader } from './polling.mts';
export type { Reading } from './polling.mts';

export function usePolling<T>(read: Reader<T>, interval: number, timeout = 4500, scope?: unknown): Reading<T> {
  const [observation, setObservation] = useState<PollObservation<T>>();
  useEffect(() => {
    let active = true;
    const dispose = startPolling(read, interval, timeout, update => {
      setObservation(previous =>
        active ? { read, scope, reading: update(readingFor(previous, read, scope)) } : previous,
      );
    });
    return () => {
      active = false;
      dispose();
    };
  }, [read, interval, timeout, scope]);
  // During the render before effect cleanup, data from a previous request is
  // never advertised as current or reported as a failed read. A different
  // resource scope discards it entirely.
  return readingFor(observation, read, scope);
}

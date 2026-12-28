// What a card of the home page shows when the page is seen again after another tab.
import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { usePolling, type Reading } from '../../shared/ui/react/usePolling.ts';

type Freshness = Reading<unknown>['freshness'];

/** How long a card goes on as it was while it is read again. A slower answer is told on the card. */
const keptMs = 2500;

export function usePageVisible() {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

/**
 * Reads again and again while the card is seen, and at once when it is seen again.
 *
 * `freshness` is the truth, and only a `current` reading permits a command. `shown` is what the card says: until the
 * first answer it stays what it was before the card was hidden, so that nothing jumps. `kept` tells that the card
 * looks ready but still waits for that answer.
 */
export function useSeenReading<T>(
  read: (signal: AbortSignal) => Promise<T>,
  interval: number,
  timeout: number,
  scope: unknown,
  visible: boolean,
) {
  const reader = useCallback(
    (signal: AbortSignal) => read(signal),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Being seen again is a new reader, which starts a new read.
    [read, visible],
  );
  const reading = usePolling(reader, interval, timeout, scope, visible);
  const { freshness } = reading;
  const waits = freshness === 'loading' || freshness === 'refreshing';
  const [settled, setSettled] = useState<{ scope: unknown; freshness: Freshness }>();
  const [returning, setReturning] = useState(!visible);
  useEffect(() => {
    if (!waits) setSettled({ scope, freshness });
  }, [waits, scope, freshness]);
  useEffect(() => {
    if (!visible) setReturning(true);
    else if (!waits) setReturning(false);
    else if (returning) {
      const slow = setTimeout(() => setReturning(false), keptMs);
      return () => clearTimeout(slow);
    }
  }, [visible, waits, returning]);
  const before = waits && (returning || !visible) && settled?.scope === scope ? settled?.freshness : undefined;
  return { ...reading, shown: before ?? freshness, kept: before === 'current' };
}

/**
 * A press on a card that still waits for its first answer is held until the answer, and `act` decides then with the new
 * reading. Any other press acts at once. The first value is the press that is held now.
 */
export function useHeldPress<T>(kept: boolean, act: (press: T) => void) {
  const [held, hold] = useState<{ press: T }>();
  const run = useEffectEvent(act);
  useEffect(() => {
    if (!held || kept) return;
    hold(undefined);
    run(held.press);
  }, [held, kept]);
  return [held?.press, (press: T) => (kept ? hold({ press }) : act(press))] as const;
}

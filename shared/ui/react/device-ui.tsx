import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { Decoder } from './device-client.ts';
import type { Reading } from './usePolling.ts';
import { resolvedTheme, subscribePresentation, type ResolvedTheme } from './presentation.ts';

type Stream = (message: (data: string) => void, failure: () => void) => () => void;

export function useDeviceFeed<T>(connect: Stream, parse: Decoder<T>, silence: number) {
  const [value, setValue] = useState<Reading<T>>({ freshness: 'loading' });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    type Attempt = { watchdog?: ReturnType<typeof setTimeout>; disconnect?: () => void };
    let active: Attempt | undefined;
    let closed = false;
    let delay = 800;

    function retire() {
      const attempt = active;
      active = undefined;
      if (!attempt) return;
      clearTimeout(attempt.watchdog);
      attempt.disconnect?.();
    }
    function start() {
      if (closed) return;
      const attempt: Attempt = {};
      active = attempt;
      function retry() {
        if (active !== attempt) return;
        retire();
        setValue(previous =>
          previous.checkedAt === undefined ? { freshness: 'unavailable' } : { ...previous, freshness: 'stale' },
        );
        timer = setTimeout(start, delay);
        delay = Math.min(delay * 2, 8000);
      }
      attempt.watchdog = setTimeout(retry, silence);
      try {
        const disconnect = connect(data => {
          if (active !== attempt) return;
          try {
            const reading = parse(JSON.parse(data));
            clearTimeout(attempt.watchdog);
            attempt.watchdog = setTimeout(retry, silence);
            delay = 800;
            setValue({ freshness: 'current', value: reading, checkedAt: Date.now() });
          } catch {
            retry();
          }
        }, retry);
        if (active === attempt) attempt.disconnect = disconnect;
        else disconnect();
      } catch {
        retry();
      }
    }
    start();
    return () => {
      closed = true;
      clearTimeout(timer);
      retire();
    };
  }, [connect, parse, silence]);
  return value;
}

export const freshnessLabel = ({ freshness }: Pick<Reading<unknown>, 'freshness'>) =>
  ({
    current: 'מחובר',
    loading: 'מתחבר…',
    refreshing: 'מרענן נתונים…',
    stale: 'החיבור נותק · מידע ישן',
    unavailable: 'השירות אינו זמין',
  })[freshness];
/** The notice of a page whose data is no longer current, or nothing. */
export const freshnessWarning = (reading: Pick<Reading<unknown>, 'freshness'>) =>
  reading.freshness === 'stale' || reading.freshness === 'unavailable' ? freshnessLabel(reading) : undefined;

export function useOperation() {
  const [busy, setBusy] = useState(false);
  const [{ notice, important }, setFeedback] = useState({ notice: '', important: false });
  const gate = useRef(false);
  const setNotice = useCallback((notice: string, important = false) => setFeedback({ notice, important }), []);
  async function perform<T>(
    task: () => Promise<T>,
    message?: string | ((value: T) => string),
    unverified?: (value: T) => boolean,
  ) {
    if (gate.current) return;
    gate.current = true;
    setBusy(true);
    setNotice('');
    try {
      const result = await task();
      if (message) setNotice(typeof message === 'function' ? message(result) : message, unverified?.(result));
      return result;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'אירעה שגיאה.', true);
    } finally {
      setBusy(false);
      gate.current = false;
    }
  }
  return { busy, notice, important, setNotice, perform };
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribePresentation, resolvedTheme);
  return { theme, setTheme: (next: ResolvedTheme) => window.homeHubPresentation?.set(next) };
}

export function DeviceDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const focused = document.activeElement;
    ref.current?.showModal();
    return () => {
      if (focused instanceof HTMLElement) focused.focus();
    };
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onClose={close}>
      <header className="section-head panel-header">
        <h2>{title}</h2>
        <button type="button" onClick={close} aria-label="סגירה">
          ✕
        </button>
      </header>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}

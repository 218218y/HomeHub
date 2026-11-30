import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Decoder } from './device-client.ts';
import type { Reading } from './usePolling.ts';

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
        setValue(previous => previous.checkedAt === undefined ? { freshness: 'unavailable' } : { ...previous, freshness: 'stale' });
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
          }
          catch { retry(); }
        }, retry);
        if (active === attempt) attempt.disconnect = disconnect;
        else disconnect();
      } catch { retry(); }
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

export const freshnessLabel = (reading: Reading<unknown>) =>
  ({ current: 'מחובר', loading: 'מתחבר…', stale: 'החיבור נותק · מידע ישן', unavailable: 'השירות אינו זמין' })[reading.freshness];

export function useOperation() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const gate = useRef(false);
  async function perform<T>(task: () => Promise<T>, message?: string | ((value: T) => string)) {
    if (gate.current) return;
    gate.current = true;
    setBusy(true);
    setNotice('');
    try {
      const result = await task();
      if (message) setNotice(typeof message === 'function' ? message(result) : message);
      return result;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'אירעה שגיאה.');
    } finally {
      setBusy(false);
      gate.current = false;
    }
  }
  return { busy, notice, setNotice, perform };
}

export function useTheme(key: string) {
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem(key) === 'light' ? 'light' : 'dark'; }
    catch { return 'dark'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(key, theme); } catch { /* Preference applies for this page. */ }
  }, [key, theme]);
  return { theme, setTheme };
}

export function ThemeButton({ theme, toggle }: { theme: string; toggle: () => void }) {
  return <button type="button" onClick={toggle}>{theme === 'light' ? 'מצב כהה' : 'מצב בהיר'}</button>;
}

export function DeviceDialog({ title, close, children }: {title: string; close: () => void; children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const focused = document.activeElement;
    ref.current?.showModal();
    return () => { if (focused instanceof HTMLElement) focused.focus(); };
  }, []);
  return <dialog ref={ref} aria-label={title} onClose={close}>
    <header className="section-head panel-header"><h2>{title}</h2><button type="button" onClick={close} aria-label="סגירה">✕</button></header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}

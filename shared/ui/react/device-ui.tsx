import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Decoder } from './device-client.ts';
import type { Reading } from './usePolling.ts';

type Stream = (message: (data: string) => void, failure: () => void) => () => void;

export function useDeviceFeed<T>(connect: Stream, parse: Decoder<T>, silence: number) {
  const [value, setValue] = useState<Reading<T>>({ freshness: 'loading' });
  const receive = useRef<(data: T) => void>(() => {});
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let watchdog: ReturnType<typeof setTimeout>;
    let closed = false;
    let disconnect = () => {};
    let delay = 800;
    function retry() {
      if (closed) return;
      disconnect();
      clearTimeout(timer);
      clearTimeout(watchdog);
      setValue(previous => previous.checkedAt === undefined ? { freshness: 'unavailable' } : { ...previous, freshness: 'stale' });
      timer = setTimeout(start, delay);
      delay = Math.min(delay * 2, 8000);
    }
    function start() {
      watchdog = setTimeout(retry, silence);
      try {
        disconnect = connect(data => {
          if (closed) return;
          try { receive.current(parse(JSON.parse(data))); }
          catch { retry(); }
        }, retry);
      } catch { retry(); }
    }
    receive.current = data => {
      if (closed) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(retry, silence);
      delay = 800;
      setValue({ freshness: 'current', value: data, checkedAt: Date.now() });
    };
    start();
    return () => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
      disconnect();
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

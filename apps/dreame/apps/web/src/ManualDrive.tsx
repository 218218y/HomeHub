import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, Square } from 'lucide-react';
import { prefix, read } from './api';
import { Modal } from './Modal';
import type { Language } from '../../../packages/i18n';

type Direction = 'forward' | 'left' | 'right';
type DriveState = 'ready' | 'arming' | 'holding' | 'stopping' | 'acknowledged' | 'uncertain' | 'blocked';

const labels = {
  he: { title: 'נהיגה ידנית במעבדה', close: 'סגור', forward: 'קדימה', left: 'סובב שמאלה', right: 'סובב ימינה', stop: 'עצור',
    instructions: 'הפעילו בשטח פנוי ובהשגחה. החזיקו כפתור או חץ במקלדת לכיוון השואב ושחררו לעצירה.',
    ready: 'מוכן', arming: 'בודק זמינות…', holding: 'שולח כיוון…', stopping: 'ממתין לאישור עצירה…',
    acknowledged: 'התקבל אישור לפקודת העצירה.', uncertain: 'העצירה לא אומתה. בדקו את השואב. נהיגה ופקודות תנועה חסומות כל עוד העצירה אינה ודאית.',
    blocked: 'לא ניתן להתחיל. השואב צריך להיות פנוי ומחוץ לעמדה.' },
  en: { title: 'Manual drive trial', close: 'Close', forward: 'Forward', left: 'Turn left', right: 'Turn right', stop: 'Stop',
    instructions: 'Use in a clear area under supervision. Hold a button or arrow relative to the robot. Release to stop.',
    ready: 'Ready', arming: 'Checking availability…', holding: 'Sending direction…', stopping: 'Waiting for stop acknowledgement…',
    acknowledged: 'The stop command was acknowledged.', uncertain: 'Stop could not be verified. Check the robot. Driving and other motion commands are blocked while the stop is uncertain.',
    blocked: 'The robot must be idle and off its dock.' },
};

type Hold = { direction: Direction; input: string; lease?: string; sequence: number; timer?: number };

export function ManualDrive({ device, csrf, online, lang }: {
  device: string; csrf: string; online: boolean; lang: Language;
}) {
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DriveState>('ready');
  const current = useRef<Hold | undefined>(undefined);
  const messages = labels[lang];

  useEffect(() => {
    const controller = new AbortController();
    void read<{ available: boolean; stopUncertain: boolean }>('/drive', 'GET', undefined, undefined, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return;
        setAvailable(value.available === true);
        if (value.stopUncertain) setState('uncertain');
      }, () => {});
    return () => controller.abort();
  }, [device]);

  const release = useCallback(async (lease: string) => {
    const response = await fetch(prefix + '/drive', { method: 'POST', keepalive: true, cache: 'no-store',
      signal: AbortSignal.timeout(6500), headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
      body: JSON.stringify({ action: 'stop', lease }) });
    if (!response.ok) throw new Error('drive stop unconfirmed');
    return (await response.json()).state as string;
  }, [csrf]);

  const stop = useCallback(() => {
    const hold = current.current;
    if (!hold) return;
    current.current = undefined;
    window.clearTimeout(hold.timer);
    if (!hold.lease) {
      setState('ready');
      return;
    }
    setState('stopping');
    void release(hold.lease).then(result => setState(result === 'stopAcknowledged' ? 'acknowledged'
      : result === 'noMovement' ? 'ready' : 'uncertain'), () => setState('uncertain'));
  }, [release]);

  useEffect(() => {
    const visibility = () => { if (document.hidden) stop(); };
    const keyup = (event: KeyboardEvent) => { if (current.current?.input === event.key) stop(); };
    window.addEventListener('blur', stop);
    window.addEventListener('pagehide', stop);
    window.addEventListener('keyup', keyup);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', stop);
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('keyup', keyup);
      document.removeEventListener('visibilitychange', visibility);
      stop();
    };
  }, [stop]);
  useEffect(() => { if (!online) stop(); }, [online, stop]);

  async function start(direction: Direction, input: string) {
    if (current.current) {
      if (current.current.input !== input) stop();
      return;
    }
    if (!online || !open || state === 'stopping' || state === 'uncertain') return;
    const hold: Hold = { direction, input, sequence: 0 };
    current.current = hold;
    setState('arming');
    try {
      const { lease } = await read<{ lease: string }>('/drive', 'POST', { action: 'arm', device }, csrf, AbortSignal.timeout(6000));
      if (current.current !== hold) { await release(lease); return; }
      hold.lease = lease;
      const renew = async () => {
        try {
          if (current.current !== hold) return;
          await read('/drive', 'POST', { action: 'hold', lease, direction, sequence: ++hold.sequence }, csrf, AbortSignal.timeout(500));
          if (current.current !== hold) return;
          setState('holding');
          hold.timer = window.setTimeout(() => void renew(), 200);
        } catch { if (current.current === hold) stop(); }
      };
      void renew();
    } catch {
      if (current.current === hold) {
        current.current = undefined;
        setState('blocked');
        void read<{ stopUncertain: boolean }>('/drive', 'GET', undefined, undefined, AbortSignal.timeout(1500))
          .then(value => { if (value.stopUncertain) setState('uncertain'); }, () => {});
      }
    }
  }

  if (!available) return state === 'uncertain' ? <p role="alert">{messages.uncertain}</p> : null;
  const close = () => { stop(); setOpen(false); };
  const items = [['forward', ArrowUp], ['left', ArrowLeft], ['right', ArrowRight]] as const;
  return <>
    <button type="button" className="secondary-button" disabled={!online} onClick={() => setOpen(true)}>{messages.title}</button>
    {state === 'uncertain' && !open && <p role="alert">{messages.uncertain}</p>}
    {open && <Modal title={messages.title} closeLabel={messages.close} close={close}>
      <p>{messages.instructions}</p>
      <div className="manual-drive-pad" dir="ltr" tabIndex={0} aria-label={messages.title}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) stop(); }}
        onKeyDown={event => {
          const direction = ({ ArrowUp: 'forward', ArrowLeft: 'left', ArrowRight: 'right' } as const)[event.key as 'ArrowUp'];
          if (event.key === ' ' || event.key === 'Escape') { event.preventDefault(); stop(); return; }
          if (!direction) return;
          event.preventDefault();
          if (!event.repeat) void start(direction, event.key);
        }}>
        {items.map(([direction, Icon]) => <button key={direction} type="button" className="secondary-button"
          aria-label={messages[direction]} disabled={!online || state === 'stopping' || state === 'uncertain'}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            void start(direction, String(event.pointerId));
          }} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}>
          <Icon size={20} aria-hidden="true" />
        </button>)}
        <button type="button" className="secondary-button manual-drive-stop" onClick={stop}><Square size={16} /> {messages.stop}</button>
      </div>
      <p role={state === 'uncertain' ? 'alert' : 'status'}>{messages[state]}</p>
    </Modal>}
  </>;
}

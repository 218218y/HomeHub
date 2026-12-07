import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, RotateCcw, Square } from 'lucide-react';
import { prefix, read } from './api';
import { Modal } from './Modal';
import type { Language } from '../../../packages/i18n';

const directions = [['forward', ArrowUp], ['left', ArrowLeft], ['turnAround', RotateCcw], ['right', ArrowRight]] as const;
type Direction = typeof directions[number][0];
const keys: ReadonlyMap<string, Direction> = new Map([
  ['ArrowUp', 'forward'], ['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['ArrowDown', 'turnAround'],
]);
type DriveState = 'ready' | 'arming' | 'holding' | 'stopping' | 'acknowledged' | 'uncertain' | 'blocked';

const labels = {
  he: { title: 'נהיגה ידנית', close: 'סגור', forward: 'קדימה', left: 'סובב שמאלה', right: 'סובב ימינה', turnAround: 'סיבוב פרסה', stop: 'עצור',
    instructions: 'הפעילו בשטח פנוי ובהשגחה. החזיקו כפתור או חץ במקלדת ושחררו לעצירה. החץ למטה שולח סיבוב פרסה אחד בכל לחיצה ממושכת.',
    ready: 'מוכן', arming: 'בודק זמינות…', holding: 'שולח כיוון…', stopping: 'ממתין לאישור עצירה…',
    acknowledged: 'התקבל אישור לפקודת העצירה.', uncertain: 'העצירה לא אומתה. בדקו את השואב. נהיגה ופקודות תנועה חסומות כל עוד העצירה אינה ודאית.',
    blocked: 'לא ניתן להתחיל. השואב צריך להיות פנוי ומחוץ לעמדה.',
    recover: 'בדוק את השואב בעמדה', checking: 'בודק את מצב השואב…', recovered: 'השואב אומת בעמדה והחסימה שוחררה.',
    recoveryFailed: 'לא התקבל אימות שהשואב במנוחה ובעמדה. החסימה נשמרה.',
    recoveryTitle: 'אימות בטיחות בעמדת הטעינה',
    recoverySteps: ['ודאו ליד השואב שהוא עצר לחלוטין.', 'כבו והפעילו את השואב מחדש.', 'הניחו את השואב ידנית בעמדת הטעינה והמתינו לסיום פעולות העמדה.'],
    confirmDock: 'אני ליד השואב והשלמתי את כל השלבים', confirmCheck: 'אמת מצב', cancel: 'ביטול',
    readOnly: 'המערכת תקרא את מצב השואב והעמדה.' },
  en: { title: 'Manual drive', close: 'Close', forward: 'Forward', left: 'Turn left', right: 'Turn right', turnAround: 'Turn around', stop: 'Stop',
    instructions: 'Use in a clear area under supervision. Hold a button or arrow key and release to stop. The down arrow requests one turn-around per hold.',
    ready: 'Ready', arming: 'Checking availability…', holding: 'Sending direction…', stopping: 'Waiting for stop acknowledgement…',
    acknowledged: 'The stop command was acknowledged.', uncertain: 'Stop could not be verified. Check the robot. Driving and other motion commands are blocked while the stop is uncertain.',
    blocked: 'The robot must be idle and off its dock.',
    recover: 'Verify the docked robot', checking: 'Checking the robot…', recovered: 'The robot was verified on its dock and the interlock was cleared.',
    recoveryFailed: 'The robot could not be verified at rest on its dock. The interlock remains active.',
    recoveryTitle: 'Verify safety at the dock',
    recoverySteps: ['Check in person that the robot has come to a complete stop.', 'Power the robot off and back on.', 'Place the robot on its charging dock by hand and wait for the dock to finish any activity.'],
    confirmDock: 'I am with the robot and completed all steps', confirmCheck: 'Check status', cancel: 'Cancel',
    readOnly: 'HomeHub will read the robot and dock status.' },
};

type Hold = { direction: Direction; input: string; lease?: string; sequence: number; timer?: number };

export function ManualDrive({ device, csrf, online, lang }: {
  device: string; csrf: string; online: boolean; lang: Language;
}) {
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DriveState>('ready');
  const [recovery, setRecovery] = useState<'' | 'checking' | 'recovered' | 'recoveryFailed'>('');
  const [confirmation, setConfirmation] = useState<null | boolean>(null);
  const current = useRef<Hold | undefined>(undefined);
  const pendingStop = useRef<Promise<boolean> | undefined>(undefined);
  const pad = useRef<HTMLDivElement>(null);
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
      if (!pendingStop.current) setState('ready');
      return;
    }
    setState('stopping');
    pendingStop.current = release(hold.lease).catch(() => 'uncertain').then(result => {
      const next = result === 'stopAcknowledged' ? 'acknowledged' : result === 'noMovement' ? 'ready' : 'uncertain';
      setState(next);
      pendingStop.current = undefined;
      return next !== 'uncertain';
    });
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
  useEffect(() => { if (open && confirmation === null) pad.current?.focus(); }, [open, confirmation]);

  async function start(direction: Direction, input: string) {
    if (current.current) {
      if (current.current.input !== input) stop();
      return;
    }
    if (!online || !open || state === 'uncertain') return;
    const hold: Hold = { direction, input, sequence: 0 };
    current.current = hold;
    if (pendingStop.current) {
      const stopped = await pendingStop.current;
      if (current.current !== hold) return;
      if (!stopped) { current.current = undefined; return; }
    }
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

  async function verifyDock() {
    if (!online || state !== 'uncertain' || recovery === 'checking' || confirmation !== true) return;
    setConfirmation(null);
    setRecovery('checking');
    try {
      const result = await read<{ state: string }>('/drive', 'POST', { action: 'recover', device, dockedAndStopped: true },
        csrf, AbortSignal.timeout(6000));
      if (result.state !== 'recovered') throw new Error('drive recovery unconfirmed');
      setState('ready');
      setRecovery('recovered');
    } catch { setRecovery('recoveryFailed'); }
  }
  const recoveryButton = state === 'uncertain' && <button type="button" className="secondary-button" disabled={!online || recovery === 'checking'}
    onClick={() => setConfirmation(false)}>{messages.recover}</button>;
  const recoveryStatus = recovery && <p role="status">{messages[recovery]}</p>;
  const close = () => { stop(); setOpen(false); };
  return <>
    {available && <button type="button" className="secondary-button" disabled={!online} onClick={() => setOpen(true)}>{messages.title}</button>}
    {state === 'uncertain' && !open && <><p role="alert">{messages.uncertain}</p>{recoveryButton}</>}
    {!open && recoveryStatus}
    {confirmation !== null && <Modal title={messages.recoveryTitle} closeLabel={messages.close} close={() => setConfirmation(null)}>
      <ol className="drive-recovery-steps">{messages.recoverySteps.map(step => <li key={step}>{step}</li>)}</ol>
      <p>{messages.readOnly}</p>
      <label className="drive-recovery-confirm">
        <input type="checkbox" checked={confirmation} onChange={event => setConfirmation(event.target.checked)} />
        {messages.confirmDock}
      </label>
      <div className="drive-recovery-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirmation(null)}>{messages.cancel}</button>
        <button type="button" className="primary-button" onClick={() => void verifyDock()}
          disabled={!confirmation || !online}>{messages.confirmCheck}</button>
      </div>
    </Modal>}
    {open && confirmation === null && <Modal title={messages.title} closeLabel={messages.close} close={close}>
      <p>{messages.instructions}</p>
      <div ref={pad} className="manual-drive-pad" dir="ltr" tabIndex={0} role="group" aria-label={messages.title}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) stop(); }}
        onKeyDown={event => {
          const direction = keys.get(event.key);
          if (event.key === ' ' || event.key === 'Escape') { event.preventDefault(); stop(); return; }
          if (!direction) return;
          event.preventDefault();
          if (!event.repeat) void start(direction, event.key);
        }}>
        {directions.map(([direction, Icon]) => <button key={direction} type="button" className="secondary-button" data-direction={direction}
          aria-label={messages[direction]} title={messages[direction]} disabled={!online || state === 'uncertain'}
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
      {recoveryButton}
      {recoveryStatus}
    </Modal>}
  </>;
}

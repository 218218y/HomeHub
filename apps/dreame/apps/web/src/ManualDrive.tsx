import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, Gamepad2, RotateCcw, RotateCw, Square } from 'lucide-react';
import { prefix, read } from './api';
import { Modal } from './Modal';
import type { Language } from '../../../packages/i18n';

const directions = [['forward', ArrowUp], ['left', RotateCcw], ['right', RotateCw], ['reverse', ArrowDown]] as const;
type Direction = typeof directions[number][0];
const keys: ReadonlyMap<string, Direction> = new Map([
  ['ArrowUp', 'forward'], ['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['ArrowDown', 'reverse'],
]);
type DriveState = 'ready' | 'arming' | 'holding' | 'stopping' | 'acknowledged' | 'uncertain' | 'blocked';

const labels = {
  he: { title: 'נהיגה ידנית', close: 'סגור', forward: 'קדימה', left: 'סובב שמאלה', right: 'סובב ימינה', reverse: 'נסיעה לאחור', stop: 'עצור',
    instructions: 'הפעילו בשטח פנוי ובהשגחה. החזיקו כפתור או חץ במקלדת ושחררו לעצירה. אפשר להחליף כיוון בלי לצאת ממצב הנהיגה. זמן החזקה מרבי: 30 שניות.',
    reverseUnavailable: 'נסיעה לאחור טרם אומתה בדגם זה ולכן חסומה.', reverseTrial: 'נסיעה לאחור ניסיונית – בהשגחה צמודה בלבד.',
    ready: 'מוכן', arming: 'בודק זמינות…', holding: 'שולח כיוון…', stopping: 'ממתין לאישור עצירה…',
    acknowledged: 'התקבל אישור לפקודת העצירה.', uncertain: 'העצירה לא אומתה. בדקו את השואב. נהיגה ופקודות תנועה חסומות כל עוד העצירה אינה ודאית.',
    blocked: 'לא ניתן להתחיל. השואב צריך להיות פנוי ומחוץ לעמדה.',
    recover: 'בדוק את השואב בעמדה', checking: 'בודק את מצב השואב…', recovered: 'השואב אומת בעמדה והחסימה שוחררה.',
    recoveryFailed: 'לא התקבל אימות שהשואב במנוחה ובעמדה. החסימה נשמרה.',
    recoveryTitle: 'אימות בטיחות בעמדת הטעינה',
    recoverySteps: ['ודאו ליד השואב שהוא עצר לחלוטין.', 'כבו והפעילו את השואב מחדש.', 'הניחו את השואב ידנית בעמדת הטעינה והמתינו לסיום פעולות העמדה.'],
    confirmDock: 'אני ליד השואב והשלמתי את כל השלבים', confirmCheck: 'אמת מצב', cancel: 'ביטול',
    readOnly: 'המערכת תקרא את מצב השואב והעמדה.' },
  en: { title: 'Manual drive', close: 'Close', forward: 'Forward', left: 'Turn left', right: 'Turn right', reverse: 'Reverse', stop: 'Stop',
    instructions: 'Use in a clear area under supervision. Hold a button or arrow key and release to stop. Change direction without leaving manual drive. Maximum hold: 30 seconds.',
    reverseUnavailable: 'Reverse is not yet verified on this model and is disabled.', reverseTrial: 'Experimental reverse – use only under close supervision.',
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

type Hold = { direction: Direction; input: string; arm?: Promise<{ lease: string }>; lease?: string; sequence: number; timer?: number; wake?: () => void };
const heartbeatMs = 200;

export function ManualDrive({ device, csrf, online, lang, map, host }: {
  device: string; csrf: string; online: boolean; lang: Language; map: ReactNode; host: HTMLElement | null;
}) {
  const [available, setAvailable] = useState(false);
  const [reverseAvailable, setReverseAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState<Direction>();
  const [state, setState] = useState<DriveState>('ready');
  const [recovery, setRecovery] = useState<'' | 'checking' | 'recovered' | 'recoveryFailed'>('');
  const [confirmation, setConfirmation] = useState<null | boolean>(null);
  const current = useRef<Hold | undefined>(undefined);
  const pendingStop = useRef<Promise<boolean> | undefined>(undefined);
  const pad = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const unavailable = useRef(false);
  const messages = labels[lang];

  const release = useCallback(async (lease: string) => {
    const response = await fetch(prefix + '/drive', { method: 'POST', keepalive: true, cache: 'no-store',
      signal: AbortSignal.timeout(6500), headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
      body: JSON.stringify({ action: 'stop', lease }) });
    if (!response.ok) throw new Error('drive stop unconfirmed');
    return (await response.json()).state as string;
  }, [csrf]);

  // One arm/stop transaction at a time, including a release during an in-flight arm.
  // A new held input may wait for the previous transaction, but cannot bypass it.
  const stop = useCallback(() => {
    const hold = current.current;
    if (!hold) return;
    current.current = undefined;
    setPressed(undefined);
    window.clearTimeout(hold.timer);
    if (!hold.arm) {
      if (!pendingStop.current) setState('ready');
      return;
    }
    setState('stopping');
    const completion = (async () => {
      let lease: string;
      try { lease = hold.lease ?? (await hold.arm!).lease; }
      catch { return 'noMovement'; } // No hold was issued without a lease.
      try { return await release(lease); }
      catch { return 'uncertain'; }
    })().then(result => {
      const next = unavailable.current ? 'uncertain' : result === 'stopAcknowledged' ? 'acknowledged' : result === 'noMovement' ? 'ready' : 'uncertain';
      if (next === 'uncertain') unavailable.current = true;
      setState(next);
      pendingStop.current = undefined;
      return next !== 'uncertain';
    });
    pendingStop.current = completion;
  }, [release]);

  useEffect(() => {
    const controller = new AbortController();
    let retry: number | undefined;
    const check = () => void read<{ available: boolean; reverseAvailable?: boolean; stopUncertain: boolean }>('/drive', 'GET', undefined, undefined, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return;
        setAvailable(value.available === true);
        setReverseAvailable(value.reverseAvailable === true);
        if (value.stopUncertain) {
          unavailable.current = true;
          stop();
          setState('uncertain');
        } else if (!value.available || (current.current?.direction === 'reverse' && !value.reverseAvailable)) stop();
      }, () => {
        if (!controller.signal.aborted && online) retry = window.setTimeout(check, 3000);
      });
    check();
    return () => { controller.abort(); window.clearTimeout(retry); };
  }, [device, online, stop]);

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
  // Modal owns initial pad focus on every mount, including StrictMode replay.
  // This effect only restores the launcher when manual drive is closed.
  useEffect(() => {
    if (!open && wasOpen.current) launcher.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (!host) { stop(); setOpen(false); setConfirmation(null); }
  }, [host, stop]);

  async function start(direction: Direction, input: string) {
    if (!online || !available || !open || unavailable.current || confirmation !== null) return;
    if (direction === 'reverse' && !reverseAvailable) { stop(); return; }
    const active = current.current;
    if (active) {
      // The newest held direction owns the lease. Releasing an older key does
      // not stop the newer direction; releasing the owner always stops.
      if (active.input === input && active.direction === direction) return;
      active.input = input;
      active.direction = direction;
      setPressed(direction);
      active.wake?.();
      return;
    }
    const hold: Hold = { direction, input, sequence: 0 };
    current.current = hold;
    setPressed(direction);
    if (pendingStop.current) {
      const stopped = await pendingStop.current;
      if (current.current !== hold) return;
      if (!stopped || unavailable.current) { current.current = undefined; setPressed(undefined); return; }
    }
    setState('arming');
    try {
      hold.arm = read<{ lease: string }>('/drive', 'POST', { action: 'arm', device }, csrf, AbortSignal.timeout(6000));
      const { lease } = await hold.arm;
      if (current.current !== hold) return; // stop() owns cleanup of this arm.
      hold.lease = lease;
      let inFlight = false;
      const renew = async () => {
        if (current.current !== hold || inFlight) return;
        window.clearTimeout(hold.timer);
        inFlight = true;
        const started = performance.now();
        const sentDirection = hold.direction;
        try {
          const result = await read<{ accepted: boolean }>('/drive', 'POST', { action: 'hold', lease, direction: sentDirection, sequence: ++hold.sequence }, csrf, AbortSignal.timeout(500));
          if (result.accepted !== true) throw new Error('hold not accepted');
          if (current.current !== hold) return;
          setState('holding');
        } catch { if (current.current === hold) stop(); }
        finally { inFlight = false; }
        if (current.current !== hold) return;
        // Send a changed intent immediately after the outstanding request. Do
        // not queue old directions or let two requests race at the server.
        const delay = sentDirection !== hold.direction ? 0 : Math.max(0, heartbeatMs - (performance.now() - started));
        hold.timer = window.setTimeout(() => void renew(), delay);
      };
      hold.wake = () => { if (!inFlight) void renew(); };
      void renew();
    } catch {
      if (current.current === hold) {
        current.current = undefined;
        setPressed(undefined);
        setState(unavailable.current ? 'uncertain' : 'blocked');
        void read<{ stopUncertain: boolean }>('/drive', 'GET', undefined, undefined, AbortSignal.timeout(1500))
          .then(value => { if (value.stopUncertain) { unavailable.current = true; stop(); setState('uncertain'); } }, () => {});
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
      unavailable.current = false;
      setState('ready');
      setRecovery('recovered');
    } catch { setRecovery('recoveryFailed'); }
  }
  const recoveryButton = state === 'uncertain' && <button type="button" className="secondary-button" disabled={!online || recovery === 'checking'}
    onClick={() => setConfirmation(false)}>{messages.recover}</button>;
  const recoveryStatus = recovery && <p role="status">{messages[recovery]}</p>;
  const close = () => { stop(); setOpen(false); };
  return <>
    {host && createPortal(<>
      {available && <button type="button" ref={launcher} className="drive-launcher" disabled={!online} onClick={() => setOpen(true)}><Gamepad2 size={20} aria-hidden="true"/><span>{messages.title}</span></button>}
      {state === 'uncertain' && !open && <><p role="alert">{messages.uncertain}</p>{recoveryButton}</>}
      {!open && recoveryStatus}
    </>, host)}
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
    {open && confirmation === null && <Modal title={messages.title} closeLabel={messages.close} close={close} className="drive-modal" initialFocusRef={pad}>
      <div className="drive-map">{map}</div>
      <div className="drive-console">
        <div className="drive-console-copy">
          <p className="drive-instructions">{messages.instructions}</p>
          <p className="drive-instructions">{reverseAvailable ? messages.reverseTrial : messages.reverseUnavailable}</p>
          <p className="drive-status" data-state={state} role={state === 'uncertain' ? 'alert' : 'status'}><i aria-hidden="true"/>{messages[state]}</p>
          {recoveryButton}
          {recoveryStatus}
        </div>
        <div ref={pad} className="manual-drive-pad" dir="ltr" tabIndex={0} role="group" aria-label={messages.title}
          onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) stop(); }}
          onKeyDown={event => {
            const direction = keys.get(event.key);
            if (event.key === ' ') { event.preventDefault(); stop(); return; }
            if (!direction) return;
            event.preventDefault();
            if (!event.repeat) void start(direction, event.key);
          }}>
          {directions.map(([direction, Icon]) => <button key={direction} type="button" className="drive-direction" data-direction={direction}
            data-held={pressed === direction || undefined} aria-label={messages[direction]} title={messages[direction]}
            disabled={!online || !available || state === 'uncertain' || (direction === 'reverse' && !reverseAvailable)}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.preventDefault();
              pad.current?.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              void start(direction, `pointer:${event.pointerId}`);
            }} onPointerUp={event => { if (current.current?.input === `pointer:${event.pointerId}`) stop(); }}
            onPointerCancel={event => { if (current.current?.input === `pointer:${event.pointerId}`) stop(); }}
            onLostPointerCapture={event => { if (current.current?.input === `pointer:${event.pointerId}`) stop(); }}
            onContextMenu={event => event.preventDefault()}>
            <Icon size={24} aria-hidden="true"/><span dir={lang === 'he' ? 'rtl' : 'ltr'}>{messages[direction]}</span>
          </button>)}
          <button type="button" className="manual-drive-stop" onPointerDown={stop} onClick={stop}><Square size={19} fill="currentColor" aria-hidden="true"/><span>{messages.stop}</span></button>
        </div>
      </div>
    </Modal>}
  </>;
}

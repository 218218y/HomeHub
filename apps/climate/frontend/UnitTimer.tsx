// The timer of an air conditioner: it runs now and the service turns it off later, once or after every time it is turned on.
import { useEffect, useState } from 'react';
import { Pencil, Timer, TimerOff, X } from 'lucide-react';
import { clock, type Device } from './api';
import { Modal } from './Modal';
import { lengthText } from '../../../shared/ui/react/length-text.ts';
import { serviceNow } from '../../../shared/ui/react/service-clock.ts';
import { WholeNumberInput } from '../../../shared/ui/react/WholeNumberInput.tsx';

const longest = 24 * 60;
const mostShortcuts = 8;

/** The minutes that are left until the unit is turned off, or nothing. Counts while the page is open. */
function useMinutesLeft(end: number | null) {
  const [now, setNow] = useState(serviceNow);
  useEffect(() => {
    if (end === null) return;
    const tick = () => setNow(serviceNow());
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, [end]);
  return end === null ? undefined : Math.max(1, Math.ceil((end - now / 1000) / 60));
}

export function TimerButton({ device, disabled, open }: { device: Device; disabled: boolean; open: () => void }) {
  const left = useMinutesLeft(device.off_at);
  const label = left ? `כיבוי בעוד ${lengthText(left)}` : 'טיימר כיבוי';
  return (
    <button
      type="button"
      className="timer-link"
      aria-haspopup="dialog"
      aria-label={`${label} · ${device.name}`}
      title={label}
      data-active={Boolean(left)}
      disabled={disabled}
      onClick={open}
    >
      <Timer size={19} aria-hidden="true" />
      {left && <span>{lengthText(left)}</span>}
    </button>
  );
}

export function TimerDialog({
  device,
  shortcuts,
  disabled,
  close,
  setTimer,
  scheduleOnce,
  mutate,
  setMessage,
}: {
  device: Device;
  shortcuts: number[];
  disabled: boolean;
  close: () => void;
  /** Zero cancels the timer that runs. */
  scheduleOnce: (power: 0 | 1) => void;
  setTimer: (id: string, minutes: number) => Promise<void>;
  /** A change of a setting. It tells its own failure. */
  mutate: (path: string, method: string, body: unknown) => Promise<unknown>;
  setMessage: (text: string) => void;
}) {
  function start(minutes: number) {
    close();
    void setTimer(device.id, minutes);
  }
  const saveShortcuts = (minutes: number[]) => void mutate('/timers', 'PUT', { minutes }).catch(() => undefined);
  const saveAutoOff = (minutes: number) =>
    void mutate(`/devices/${device.id}/auto-off`, 'PUT', { minutes })
      .then(() => setMessage(minutes ? 'הכיבוי האוטומטי נשמר. הוא יחול מההדלקה הבאה.' : 'הכיבוי האוטומטי בוטל'))
      .catch(() => undefined);
  const [minutes, setMinutes] = useState(30);
  const [editing, setEditing] = useState(false);
  const left = useMinutesLeft(device.off_at);
  const on = device.state.power === 1;
  const valid = minutes >= 1 && minutes <= longest;
  return (
    <Modal title={`טיימר · ${device.name}`} close={close}>
      <div className="unit-timer">
        {device.off_at !== null && left ? (
          <div className="unit-timer-now" role="status">
            <Timer size={24} aria-hidden="true" />
            <span>
              <strong>ייכבה בעוד {lengthText(left)}</strong>
              <small>
                בשעה <bdi>{clock(device.off_at)}</bdi>
              </small>
            </span>
            <button type="button" className="secondary" disabled={disabled} onClick={() => start(0)}>
              <TimerOff size={17} aria-hidden="true" />
              ביטול הטיימר
            </button>
          </div>
        ) : null}
        {device.timer_failed && (
          <p className="report-note" role="alert">
            הטיימר האחרון לא הצליח לכבות את המזגן. כדאי לבדוק את החיבור שלו ולכבות אותו ידנית.
          </p>
        )}
        <details className="unit-timer-once">
          <summary>תזמון חד־פעמי לפי תאריך ושעה</summary>
          <p className="note">
            התזמון נשמר ב־HomeHub ודורש מחשב זמין בשעת הביצוע. טיימר שהוגדר בשלט עשוי לפעול בנפרד גם אם אינו מופיע כאן.
          </p>
          <div className="row-actions">
            <button type="button" className="secondary" disabled={disabled} onClick={() => scheduleOnce(1)}>
              בחירת שעת הפעלה
            </button>
            <button type="button" className="secondary" disabled={disabled} onClick={() => scheduleOnce(0)}>
              בחירת שעת כיבוי
            </button>
          </div>
        </details>
        <section aria-labelledby="unit-timer-times">
          <div className="unit-timer-head">
            <h3 id="unit-timer-times">{left ? 'שינוי הזמן' : on ? 'כיבוי בעוד' : 'הפעלה, וכיבוי אחרי'}</h3>
            <button type="button" className="icon-text" aria-pressed={editing} onClick={() => setEditing(!editing)}>
              <Pencil size={14} aria-hidden="true" />
              {editing ? 'סיום עריכה' : 'עריכת הזמנים'}
            </button>
          </div>
          <div className="unit-timer-times">
            {shortcuts.map(value => (
              <button
                key={value}
                type="button"
                aria-label={editing ? `הסרת ${lengthText(value)}` : undefined}
                disabled={!editing && disabled}
                onClick={() => (editing ? saveShortcuts(shortcuts.filter(item => item !== value)) : start(value))}
              >
                {lengthText(value)}
                {editing && <X size={15} aria-hidden="true" />}
              </button>
            ))}
            {!shortcuts.length && <p className="note">אין זמנים שמורים. בחרו זמן ולחצו ״שמירה כקיצור״.</p>}
          </div>
          <form
            noValidate
            onSubmit={event => {
              event.preventDefault();
              start(minutes);
            }}
          >
            <Length name="זמן אחר" minutes={minutes} change={setMinutes} />
            <div className="row-actions">
              <button className="primary" disabled={disabled || !valid}>
                {on ? 'הפעלת הטיימר' : 'הפעלה עם טיימר'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!valid || shortcuts.includes(minutes) || shortcuts.length >= mostShortcuts}
                onClick={() => saveShortcuts([...shortcuts, minutes])}
              >
                שמירה כקיצור
              </button>
            </div>
          </form>
        </section>
        <AutoOff key={device.auto_off} device={device} save={saveAutoOff} />
      </div>
    </Modal>
  );
}

function AutoOff({ device, save }: { device: Device; save: (minutes: number) => void }) {
  const [enabled, setEnabled] = useState(device.auto_off > 0);
  const [minutes, setMinutes] = useState(device.auto_off || 60);
  const wanted = enabled ? minutes : 0;
  return (
    <form
      className="unit-timer-always"
      noValidate
      onSubmit={event => {
        event.preventDefault();
        save(wanted);
      }}
    >
      <label className="unit-timer-switch">
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
        <span>
          <strong>כיבוי אוטומטי אחרי כל הדלקה</strong>
          <small>
            {device.auto_off
              ? `כרגע: ${lengthText(device.auto_off)} אחרי כל הדלקה, גם מהשלט ובתזמון.`
              : 'חל על כל הדלקה, גם מהשלט ובתזמון.'}
          </small>
        </span>
      </label>
      {enabled && <Length name="הזמן אחרי הדלקה" minutes={minutes} change={setMinutes} />}
      {wanted !== device.auto_off && (
        <button className="primary" disabled={wanted < 0 || wanted > longest || (enabled && !minutes)}>
          שמירה
        </button>
      )}
    </form>
  );
}

/** Hours and minutes of one length of time. 90 minutes may be typed too, and become an hour and a half on leaving. */
function Length({ name, minutes, change }: { name: string; minutes: number; change: (minutes: number) => void }) {
  const [typed, setTyped] = useState<{ hours: number; rest: number }>();
  const shown = typed ?? { hours: Math.floor(minutes / 60), rest: minutes % 60 };
  const type = (part: Partial<typeof shown>) => {
    const next = { ...shown, ...part };
    setTyped(next);
    change(next.hours * 60 + next.rest);
  };
  const leave = () => {
    setTyped(undefined);
    change(Math.min(longest, minutes));
  };
  return (
    <fieldset className="unit-timer-length">
      <legend>{name}</legend>
      <label>
        שעות
        <WholeNumberInput min={0} max={24} value={shown.hours} change={hours => type({ hours })} leave={leave} />
      </label>
      <label>
        דקות
        <WholeNumberInput min={0} max={59} value={shown.rest} change={rest => type({ rest })} leave={leave} />
      </label>
    </fieldset>
  );
}

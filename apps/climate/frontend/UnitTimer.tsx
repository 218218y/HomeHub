// The timer of an air conditioner: it runs now and the service turns it off later, once or after every time it is turned on.
import { useEffect, useState } from 'react';
import { Pencil, Timer, TimerOff, X } from 'lucide-react';
import { clock, type Device } from './api';
import { Modal } from './Modal';
import { lengthText } from '../../../shared/ui/react/length-text.ts';

const longest = 24 * 60;
const mostShortcuts = 8;

/** The minutes that are left until the unit is turned off, or nothing. Counts while the page is open. */
function useMinutesLeft(end: number | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (end === null) return;
    const tick = () => setNow(Date.now());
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
  mutate,
  setMessage,
}: {
  device: Device;
  shortcuts: number[];
  disabled: boolean;
  close: () => void;
  /** Zero cancels the timer that runs. */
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
        <p>HomeHub שולח את פקודת הכיבוי. עד הכיבוי השאירו לפחות מחשב אחד עם הטיימר פעיל ומחובר למזגן.</p>
        {device.state.timer_on || device.state.timer_off ? (
          <p role="status">המזגן מדווח גם על טיימר פנימי. שינוי כאן אינו מבטל אותו.</p>
        ) : null}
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

/** Hours and minutes of one length of time. */
function Length({ name, minutes, change }: { name: string; minutes: number; change: (minutes: number) => void }) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return (
    <fieldset className="unit-timer-length">
      <legend>{name}</legend>
      <label>
        שעות
        <input
          type="number"
          inputMode="numeric"
          min={0}
          max={24}
          value={hours}
          onChange={event => change(Math.min(24, Math.max(0, Math.trunc(Number(event.target.value)))) * 60 + rest)}
        />
      </label>
      <label>
        דקות
        <input
          type="number"
          inputMode="numeric"
          min={0}
          max={59}
          value={rest}
          onChange={event => change(hours * 60 + Math.min(59, Math.max(0, Math.trunc(Number(event.target.value)))))}
        />
      </label>
    </fieldset>
  );
}

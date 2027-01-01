import { useState, useSyncExternalStore } from 'react';
import type { Device } from './contracts.ts';
const levels = [50, 250, 500, 1000, 1500, 2000];
const times = [5, 15, 30, 60, 120, 240];
const changed = 'homehub-switcher-load';
function subscribe(update: () => void) {
  window.addEventListener(changed, update);
  window.addEventListener('storage', update);
  return () => {
    window.removeEventListener(changed, update);
    window.removeEventListener('storage', update);
  };
}
function useAlert(device: Device) {
  const key = 'homehub.switcher.load.' + device.id;
  const raw = useSyncExternalStore(subscribe, () => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  const [level, delay] = (raw ?? '').split('/').map(Number);
  const watts = level && levels.includes(level) ? level : 0;
  const minutes = delay && times.includes(delay) ? delay : 30;
  const seconds = device.load_seconds?.[watts] ?? 0;
  const active = Boolean(
    watts && device.online && device.state === 'on' && (device.watts ?? 0) >= watts && seconds >= minutes * 60,
  );
  return { key, watts, minutes, active };
}
export function LoadWarning({ device }: { device: Device }) {
  const { active, watts, minutes } = useAlert(device);
  return active ? (
    <p className="device-alert" role="status">
      צריכה של {watts} ואט ומעלה במשך {minutes} דקות לפחות
    </p>
  ) : null;
}
export function LoadSettings({ device }: { device: Device }) {
  const { key, watts, minutes } = useAlert(device);
  const [failed, setFailed] = useState(false);
  function save(level: number, time: number) {
    try {
      if (level) localStorage.setItem(key, level + '/' + time);
      else localStorage.removeItem(key);
      window.dispatchEvent(new Event(changed));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  if (!device.load_seconds) return null;
  return (
    <details className="energy-budget">
      <summary>התראת צריכה ממושכת · {watts ? watts + ' ואט ומעלה' : 'כבויה'}</summary>
      <label>
        סף הספק
        <select value={watts} onChange={e => save(Number(e.target.value), minutes)}>
          <option value={0}>ללא התראה</option>
          {levels.map(w => (
            <option key={w} value={w}>
              {w} ואט
            </option>
          ))}
        </select>
      </label>
      <label>
        משך רצוף
        <select disabled={!watts} value={minutes} onChange={e => save(watts, Number(e.target.value))}>
          {times.map(t => (
            <option key={t} value={t}>
              {t} דקות
            </option>
          ))}
        </select>
      </label>
      <small>התראה בכרטיס המתג בדפדפן הזה. נתק במדידות מאפס את הספירה. השקע נשאר בשליטתכם.</small>
      {failed && <p role="alert">לא ניתן לשמור את ההתראה בדפדפן</p>}
    </details>
  );
}

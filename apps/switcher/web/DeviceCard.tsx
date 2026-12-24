import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { dateTime, labels, type Device } from './contracts.ts';
import { heading, showState } from './format.ts';

function stateText(device: Device, online: boolean) {
  if (!online) return 'לא זמין';
  if (device.busy) return 'פעולה בתהליך';
  return device.auth_required ? 'נדרש מפתח Switcher' : showState(device.state);
}

/** The card of a switch on the home page. */
export function SwitchShortcut({
  device,
  connected,
  viewOnly,
  operation,
  power,
}: {
  device: Device;
  connected: boolean;
  viewOnly: boolean;
  operation: ReturnType<typeof useOperation>;
  power: (on: boolean) => void;
}) {
  const online = connected && device.online;
  const disabled = !online || device.busy || operation.busy;
  return (
    <article
      className="device switcher-shortcut"
      data-state={online ? (device.state ?? 'unknown') : 'offline'}
      aria-label={heading(device)}
    >
      <div className="shortcut-switcher-head">
        <span className="socket" aria-hidden="true">
          <i />
        </span>
        <div className="identity">
          <h2 dir="auto">{heading(device)}</h2>
          <p dir="auto">{[device.room, device.model].filter(Boolean).join(' · ')}</p>
        </div>
      </div>
      <div className="reading">
        <span className="state">{stateText(device, online)}</span>
        {online && typeof device.watts === 'number' && (
          <span className="reading-value" dir="ltr">
            {device.watts} W
          </span>
        )}
        {online && device.state === 'on' && device.remaining && device.remaining !== '00:00:00' && (
          <span>נותרו {device.remaining}</span>
        )}
      </div>
      {device.power && (
        <div className="actions">
          <button
            className="primary"
            disabled={viewOnly || disabled || (device.state !== 'on' && device.state !== 'off')}
            aria-pressed={device.state === 'on'}
            onClick={() => power(device.state !== 'on')}
          >
            {device.state === 'on' ? '⏻ כיבוי' : '⏻ הפעלה'}
          </button>
        </div>
      )}
      {(operation.busy || operation.notice) && (
        <p className="shortcut-card-notice" role="status">
          {operation.busy ? 'מבצע…' : operation.notice}
        </p>
      )}
    </article>
  );
}

export function DeviceCard({
  device,
  connected,
  busy,
  readonly,
  viewOnly,
  alert,
  power,
  refresh,
  favorite,
  open,
}: {
  device: Device;
  connected: boolean;
  busy: boolean;
  readonly: boolean;
  viewOnly: boolean;
  alert: boolean;
  power: (on: boolean) => void;
  refresh: () => void;
  favorite: () => void;
  open: (kind: 'settings' | 'timer' | 'auto' | 'schedule') => void;
}) {
  const online = connected && device.online;
  const disabled = !online || device.busy || busy;
  const summary = device.schedule_summary;
  return (
    <article className="device" data-state={online ? (device.state ?? 'unknown') : 'offline'}>
      <div className="device-top">
        <span className="socket" aria-hidden="true">
          <i />
        </span>
        <button
          className="favorite"
          aria-label="מועדף"
          aria-pressed={Boolean(device.favorite)}
          disabled={!connected || readonly || busy}
          onClick={favorite}
        >
          {device.favorite ? '★' : '☆'}
        </button>
      </div>
      <div className="identity">
        <h2 dir="auto">{heading(device)}</h2>
        <p dir="auto">{[device.room, device.model].filter(Boolean).join(' · ')}</p>
      </div>
      <div className="reading">
        <span className="state">{stateText(device, online)}</span>
        {online && device.watts !== null && (
          <span className="reading-value" dir="ltr">
            {device.watts} W
          </span>
        )}
        {online && device.state === 'on' && device.remaining && device.remaining !== '00:00:00' && (
          <span>נותרו {device.remaining} לפי העדכון האחרון</span>
        )}
      </div>
      <div className="device-details">
        {online && device.reading_age !== null && (
          <span>
            {device.source === 'tcp' ? 'קריאת TCP' : device.source === 'udp' ? 'עדכון מהמכשיר' : 'ממתין לקריאה'} · לפני{' '}
            {device.reading_age} שנ׳
            {device.tcp === false && ' · קריאת TCP נכשלה'}
          </span>
        )}
        {device.auto_shutdown && (
          <button className="quick-auto" disabled={disabled} onClick={() => open('auto')}>
            כיבוי אוטומטי
            {online && device.auto_seconds !== null
              ? device.auto_seconds
                ? ' · ' + Math.ceil(device.auto_seconds / 60) + ' דק׳'
                : ' · ללא הגבלה'
              : ''}
          </button>
        )}
        {summary && (
          <span>
            {summary.stale || !connected
              ? 'נתוני התזמונים דורשים רענון'
              : summary.active +
                ' תזמונים פעילים' +
                (summary.next
                  ? ' · הבא ' + dateTime.format(summary.next.at * 1000) + ' · ' + (labels[summary.next.action] ?? '')
                  : '')}
          </span>
        )}
        {alert && <span className="device-alert">פעולה ממתינה לבדיקה</span>}
      </div>
      <div className="actions">
        {device.power && (
          <>
            <button
              className="primary"
              disabled={viewOnly || disabled || !['on', 'off'].includes(device.state ?? '')}
              onClick={() => power(device.state !== 'on')}
            >
              {device.state === 'on' ? '⏻ כיבוי' : '⏻ הפעלה'}
            </button>
            <button disabled={disabled} onClick={refresh}>
              בדוק מצב
            </button>
          </>
        )}
        {device.timer && (
          <button disabled={viewOnly || disabled} onClick={() => open('timer')}>
            טיימר
          </button>
        )}
        {device.schedules && (
          <button disabled={disabled} onClick={() => open('schedule')}>
            תזמונים
          </button>
        )}
        <button disabled={!connected || readonly} onClick={() => open('settings')}>
          הגדרות
        </button>
      </div>
    </article>
  );
}

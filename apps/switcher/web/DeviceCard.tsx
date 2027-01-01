import { LoadWarning } from './LoadAlert.tsx';
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import { labels, type Device } from './contracts.ts';
import { DevicePicture, PowerMeter } from './DevicePicture.tsx';
import { heading, showState } from './format.ts';
import { lengthText } from '../../../shared/ui/react/length-text.ts';
import { remainingText, wattsText } from './words.ts';
import { Icon, type IconName } from './icons.tsx';

type Open = (kind: 'timer' | 'auto' | 'energy' | 'schedules' | 'settings' | 'log') => void;
type Props = {
  device: Device;
  connected: boolean;
  /** Another command is on its way. This page sends one at a time. */
  busy: boolean;
  viewOnly: boolean;
  alert: boolean;
  /** What this device was just told to do, until the device confirms it. */
  asked: boolean | undefined;
  power: (on: boolean, minutes?: number) => void;
  refresh: () => void;
  favorite: () => void;
  open: Open;
};

export function DeviceCard(props: Props) {
  const { device, connected, busy, viewOnly, alert, asked, open } = props;
  const online = connected && device.online;
  const on = online && device.state === 'on';
  const state = !online ? 'offline' : (device.state ?? 'unknown');
  return (
    <article className="device" data-state={state} data-busy={online && (busy || device.busy)}>
      <header className="device-head">
        <div>
          <h2 dir="auto">{heading(device)}</h2>
          <p>{[online ? undefined : 'לא זמין', device.room || device.model].filter(Boolean).join(' · ')}</p>
        </div>
        <button
          className="key"
          aria-label="מועדף"
          title="מועדף"
          aria-pressed={Boolean(device.favorite)}
          disabled={!connected || viewOnly || busy}
          onClick={props.favorite}
        >
          <Icon name="star" />
        </button>
        <button className="key" aria-label="שם וחדר" title="שם וחדר" onClick={() => open('settings')}>
          <Icon name="edit" />
        </button>
      </header>
      <div className="device-stage" data-asked={asked !== undefined}>
        <PowerMeter watts={on ? device.watts : null} reading={<StageReading device={device} online={online} />}>
          <DevicePicture device={device} />
        </PowerMeter>
      </div>
      <div className="device-controls">
        {online && <LoadWarning device={device} />}
        {alert && (
          <button className="device-alert" onClick={() => open('log')}>
            <Icon name="warning" />
            פעולה ממתינה לבדיקה
          </button>
        )}
        {device.auth_required && online && (
          <p className="device-note">הדגם הזה מקבל פקודות רק עם מפתח Switcher. אפשר לראות את מצבו כאן.</p>
        )}
        <PowerControls {...props} online={online} />
        <Facts {...props} online={online} />
        <ReadingLine {...props} online={online} />
      </div>
    </article>
  );
}

function StageReading({ device, online }: { device: Device; online: boolean }) {
  const on = online && device.state === 'on';
  const left = on ? remainingText(device.remaining) : undefined;
  return (
    <>
      <strong className="state">
        {!online ? '—' : on && device.watts !== null ? <bdi>{wattsText(device.watts)}</bdi> : showState(device.state)}
      </strong>
      <small>{!online ? 'לא זמין' : left ? 'נותרו ' + left : on ? 'פעיל עכשיו' : ' '}</small>
    </>
  );
}

function PowerControls({ device, online, busy, viewOnly, asked, power, open }: Props & { online: boolean }) {
  if (!device.power && online) return null;
  const on = device.state === 'on';
  const disabled = viewOnly || !online || device.busy || busy;
  return (
    <>
      <button
        className={on && online ? 'power-key' : 'power-key primary'}
        disabled={disabled || !['on', 'off'].includes(device.state ?? '')}
        onClick={() => power(!on)}
      >
        <Icon name="power" />
        {asked === undefined ? (on && online ? 'כיבוי' : 'הפעלה') : asked ? 'מפעיל…' : 'מכבה…'}
      </button>
      {device.timer && (
        <div className="timers" role="group" aria-label="הפעלה עם טיימר">
          {[15, 30, 60, 90].map(minutes => (
            <button
              key={minutes}
              disabled={disabled}
              aria-label={`הפעלה ל־${minutes} דק׳`}
              onClick={() => power(true, minutes)}
            >
              {minutes + ' '}
              <small>דק׳</small>
            </button>
          ))}
          <button disabled={disabled} aria-label="הפעלה לזמן אחר" title="זמן אחר" onClick={() => open('timer')}>
            <Icon name="timer" />
          </button>
        </div>
      )}
    </>
  );
}

const Fact = ({
  icon,
  label,
  value,
  disabled,
  press,
}: {
  icon: IconName;
  label: string;
  value: string;
  disabled: boolean;
  press: () => void;
}) => (
  <button className="fact" disabled={disabled} onClick={press}>
    <Icon name={icon} />
    <span>
      <small>{label}</small>
      <span>{value}</span>
    </span>
    <Icon name="back" />
  </button>
);

function Facts({ device, connected, online, open }: Props & { online: boolean }) {
  const { auto_seconds: seconds, schedule_summary: summary } = device;
  const metered = device.energy === true || device.watts !== null;
  if (!device.auto_shutdown && !device.schedules && !metered) return null;
  const auto = !online || seconds === null ? 'טרם נקרא' : seconds ? lengthText(Math.ceil(seconds / 60)) : 'ללא הגבלה';
  const schedules =
    !summary || summary.stale || !connected
      ? 'דורש רענון'
      : summary.next
        ? `${labels[summary.next.action] ?? ''} ${nearTime(summary.next.at * 1000)}`
        : 'אין תזמון קרוב';
  return (
    <div className="facts">
      {metered && (
        <Fact icon="energy" label="צריכת חשמל" value="היסטוריה ועלות" disabled={false} press={() => open('energy')} />
      )}
      {device.schedules && (
        <Fact
          icon="schedules"
          label={
            summary?.active === 1 ? 'תזמון פעיל אחד' : summary?.active ? summary.active + ' תזמונים פעילים' : 'תזמונים'
          }
          value={schedules}
          disabled={!connected}
          press={() => open('schedules')}
        />
      )}
      {device.auto_shutdown && (
        <Fact icon="timer" label="כיבוי אוטומטי" value={auto} disabled={!online} press={() => open('auto')} />
      )}
    </div>
  );
}

function ReadingLine({ device, online, busy, refresh }: Props & { online: boolean }) {
  if (!online) return null;
  const age = device.reading_age;
  return (
    <footer className="device-foot">
      <p>
        {age === null || device.source === null ? 'ממתין לקריאה' : age < 10 ? 'עודכן עכשיו' : `עודכן לפני ${age} שנ׳`}
        {device.tcp === false && ' · קריאה ישירה נכשלה'}
      </p>
      <button disabled={device.auth_required || device.busy || busy} onClick={refresh}>
        <Icon name="refresh" />
        בדוק מצב
      </button>
    </footer>
  );
}

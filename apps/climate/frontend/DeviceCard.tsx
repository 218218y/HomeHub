// The card of one air conditioner, and the parts that its full control shows too.
import type { ReactNode } from 'react';
import {
  ArrowUpLeft,
  CircleGauge,
  Clock3,
  Droplet,
  Fan,
  Minus,
  Plus,
  Power,
  Snowflake,
  Star,
  Sun,
  Thermometer,
} from 'lucide-react';
import { actionLabel, clock, fans, modes, type Action, type Device, type Schedule } from './api';
import { viewOnlyPage } from '../../../shared/ui/react/device-client';
import { climateModes, climateTone } from '../../../shared/ui/react/climate-mode.mts';

export const modeIcons = [CircleGauge, Snowflake, Droplet, Fan, Sun];

/** What the unit does now: the name of its colour, and the words and the sign for it. */
export function deviceState(d: Device, connected: boolean) {
  const power = d.state.power;
  const active = power === 1 ? true : power === 0 ? false : undefined;
  const tone = climateTone(connected && d.online, active, d.state.mode);
  if (!connected) return { tone, label: 'אין חיבור לשירות', Icon: Power };
  if (tone === 'offline') return { tone, label: 'לא זמין', Icon: Power };
  if (tone === 'off') return { tone, label: 'כבוי', Icon: Power };
  if (tone === 'unknown') return { tone, label: 'מצב לא ידוע', Icon: CircleGauge };
  const mode = Number(d.state.mode);
  const Icon = modeIcons[mode];
  return Icon ? { tone, label: `פועל · ${modes[mode]}`, Icon } : { tone, label: 'פועל', Icon: Fan };
}

/** The state of the unit, or that a command is on its way to it. */
export function DeviceStatus({
  device,
  connected = true,
  pending,
}: {
  device: Device;
  connected?: boolean;
  pending: boolean;
}) {
  const { label, Icon } = deviceState(device, connected);
  if (pending)
    return (
      <span className="device-status" role="status">
        שולח פקודה…
      </span>
    );
  return (
    <span className="device-status">
      <Icon size={15} aria-hidden="true" />
      {label}
    </span>
  );
}

export function PowerButton({
  device: d,
  label,
  connected = true,
  disabled,
  control,
}: {
  device: Device;
  label: string;
  connected?: boolean;
  disabled: boolean;
  control: (action: Action) => void;
}) {
  const active = d.state.power === 1;
  const known = connected && d.online && (active || d.state.power === 0);
  return (
    <button
      type="button"
      className="power"
      aria-label={label}
      aria-pressed={known ? active : undefined}
      onClick={() => control({ power: active ? 0 : 1 })}
      disabled={disabled || !d.capabilities.includes('power')}
    >
      <Power size={21} aria-hidden="true" />
    </button>
  );
}

export function ReadingDetails({
  device: d,
  outdoor = false,
  children,
}: {
  device: Device;
  outdoor?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="reading-details">
      {d.state.room !== undefined && (
        <span className="reading-item">
          <Thermometer size={17} aria-hidden="true" />
          <span>
            בחדר <bdi>{String(d.state.room)}°</bdi>
          </span>
        </span>
      )}
      {outdoor && d.state.outdoor !== undefined && (
        <span className="reading-item">
          <Sun size={17} aria-hidden="true" />
          <span>
            בחוץ <bdi>{String(d.state.outdoor)}°</bdi>
          </span>
        </span>
      )}
      {d.state.fan !== undefined && (
        <span className="reading-item">
          <Fan size={17} aria-hidden="true" />
          <span>
            מפוח · <bdi>{fans[Number(d.state.fan)] || '—'}</bdi>
          </span>
        </span>
      )}
      {children}
    </div>
  );
}

const coldest = 16,
  hottest = 30;

/** Two thirds of a ring, from the coldest target on the left to the hottest on the right. */
function TemperatureArc({ value }: { value?: number | undefined }) {
  const part = value === undefined ? undefined : (value - coldest) / (hottest - coldest);
  const angle = ((150 + 240 * (part ?? 0)) * Math.PI) / 180;
  const arc = 'M23.8 144A88 88 0 1 1 176.2 144';
  return (
    <svg className="temperature-arc" viewBox="0 0 200 156" aria-hidden="true">
      <path d={arc} />
      {part !== undefined && (
        <>
          <path className="arc-value" d={arc} pathLength={1} strokeDasharray={`${part} 2`} />
          <circle cx={100 + 88 * Math.cos(angle)} cy={100 + 88 * Math.sin(angle)} r={8} />
        </>
      )}
    </svg>
  );
}

/** The target temperature inside its arc, with one step at each side. `children` stands in the opening of the arc. */
export function TemperatureDial({
  device,
  disabled,
  control,
  open,
  children,
}: {
  device: Device;
  disabled: boolean;
  control: (action: Action) => void;
  open?: (() => void) | undefined;
  children: ReactNode;
}) {
  const temperature = typeof device.state.temperature === 'number' ? device.state.temperature : undefined;
  const unit = device.state.fahrenheit ? '°F' : '°';
  const adjustable = device.capabilities.includes('temperature') && !device.state.fahrenheit;
  const value =
    adjustable &&
    temperature !== undefined &&
    Number.isInteger(temperature) &&
    temperature >= coldest &&
    temperature <= hottest
      ? temperature
      : undefined;
  const reading = (
    <>
      <small dir="rtl">טמפרטורת יעד</small>
      <bdi>
        {temperature === undefined ? (
          '—'
        ) : (
          <>
            {temperature}
            <span className="temperature-unit">{unit}</span>
          </>
        )}
      </bdi>
    </>
  );
  const step = (change: 1 | -1) =>
    adjustable && (
      <button
        type="button"
        className="temperature-step"
        disabled={disabled || value === undefined || value === (change > 0 ? hottest : coldest)}
        onClick={() => {
          if (value !== undefined) control({ temperature: value + change });
        }}
        aria-label={change > 0 ? 'העלאת טמפרטורה' : 'הורדת טמפרטורה'}
      >
        {change > 0 ? <Plus size={22} /> : <Minus size={22} />}
      </button>
    );
  return (
    <div className="setpoint" role="group" dir="ltr" aria-label={`טמפרטורת יעד · ${device.name}`}>
      {step(-1)}
      <div className="temperature-dial">
        <TemperatureArc value={value} />
        {open ? (
          <button type="button" className="temperature" onClick={open}>
            {reading}
          </button>
        ) : (
          <div className="temperature">{reading}</div>
        )}
        <div className="dial-status" dir="rtl">
          {children}
        </div>
      </div>
      {step(1)}
    </div>
  );
}

/** The working mode, one press away. Each sign has the colour that the card takes with it. */
function ModeRail({
  device,
  disabled,
  control,
}: {
  device: Device;
  disabled: boolean;
  control: (action: Action) => void;
}) {
  if (!device.capabilities.includes('mode')) return null;
  return (
    <div className="mode-rail" role="group" aria-label="מצב עבודה">
      {modeIcons.map((Icon, mode) => {
        const selected = device.state.mode === mode;
        return (
          <button
            type="button"
            key={mode}
            data-climate={climateModes[mode]}
            aria-label={modes[mode]}
            title={modes[mode]}
            aria-pressed={selected}
            disabled={disabled}
            onClick={() => {
              if (!selected) control({ mode });
            }}
          >
            <Icon size={19} aria-hidden="true" />
            {selected && <span>{modes[mode]}</span>}
          </button>
        );
      })}
    </div>
  );
}

function CardBottom({
  scheduling,
  show,
  showSchedules,
}: {
  scheduling: Schedule[];
  show: () => void;
  showSchedules: () => void;
}) {
  const next = scheduling.filter(s => s.next).sort((a, b) => Number(a.next) - Number(b.next))[0];
  return (
    <div className="device-bottom">
      <button type="button" className="schedule-link" onClick={showSchedules}>
        <Clock3 size={16} aria-hidden="true" />
        <span className="schedule-label">
          {next && next.next ? `${actionLabel(next.next_action)} · ${clock(next.next)}` : 'תזמונים מקומיים'}
        </span>
        <span className="count">{scheduling.filter(s => s.enabled && s.next).length}</span>
      </button>
      <button type="button" className="detail-link" onClick={show}>
        שליטה מלאה <ArrowUpLeft size={17} aria-hidden="true" />
      </button>
    </div>
  );
}

export function DeviceCard({
  device: d,
  list,
  connected,
  pending,
  control,
  show,
  showSchedules,
  favorite,
  scheduling,
  move,
}: {
  device: Device;
  list: boolean;
  connected: boolean;
  pending: boolean;
  control: (action: Action) => void;
  show: () => void;
  showSchedules: () => void;
  favorite?: (() => void) | undefined;
  scheduling: Schedule[];
  move?: ((direction: number) => void) | undefined;
}) {
  const { tone } = deviceState(d, connected);
  const disabled = viewOnlyPage() || !connected || !d.online || pending;
  return (
    <article
      className={`device-card climate-surface${list ? ' compact' : ''}`}
      data-climate={tone}
      data-id={d.id}
      aria-busy={pending}
      tabIndex={move ? 0 : undefined}
      aria-label={d.name}
      aria-keyshortcuts={move ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      onKeyDown={event => {
        if (
          !move ||
          event.target !== event.currentTarget ||
          !event.altKey ||
          !['ArrowUp', 'ArrowDown'].includes(event.key)
        )
          return;
        event.preventDefault();
        move(event.key === 'ArrowUp' ? -1 : 1);
      }}
      onClick={event => {
        // A press beside a control was meant for that control.
        if (event.target instanceof Element && !event.target.closest('button, .setpoint, .mode-rail')) show();
      }}
    >
      <div className="device-top">
        <button type="button" className="device-name" title={d.name} onClick={show}>
          <strong>{d.name}</strong>
          <small>{d.area || 'ללא אזור'}</small>
        </button>
        {favorite && (
          <button
            type="button"
            className="star with-tooltip"
            aria-label={d.favorite ? 'הסרה ממועדפים' : 'הוספה למועדפים'}
            aria-pressed={d.favorite}
            onClick={favorite}
          >
            <Star size={18} aria-hidden="true" />
          </button>
        )}
        <PowerButton
          device={d}
          label={`${d.state.power === 1 ? 'כיבוי' : 'הפעלה'} ${d.name}`}
          connected={connected}
          disabled={disabled}
          control={control}
        />
      </div>
      <TemperatureDial device={d} disabled={disabled} control={control} open={show}>
        <DeviceStatus device={d} connected={connected} pending={pending} />
      </TemperatureDial>
      <ReadingDetails device={d}>
        {(!connected || !d.online) && (
          <span className="reading-item">
            {connected && d.last_seen ? `נראה לאחרונה ${clock(d.last_seen, true)}` : 'נתונים אחרונים'}
          </span>
        )}
      </ReadingDetails>
      <ModeRail device={d} disabled={disabled} control={control} />
      <CardBottom scheduling={scheduling} show={show} showSchedules={showSchedules} />
    </article>
  );
}

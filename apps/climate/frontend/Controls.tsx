import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowUpLeft,
  CircleGauge,
  Clock3,
  Crosshair,
  Droplet,
  Fan,
  Headphones,
  Leaf,
  Lightbulb,
  Lock,
  Minus,
  Moon,
  MoveHorizontal,
  MoveVertical,
  Plus,
  Power,
  ScanLine,
  Snowflake,
  Star,
  Sun,
  Thermometer,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import {
  actionLabel,
  clock,
  fans,
  modes,
  horizontalSwing,
  verticalSwing,
  type Action,
  type Device,
  type Schedule,
} from './api';
import { viewOnlyPage } from '../../../shared/ui/react/device-client';

export function Modal({
  title,
  children,
  close,
  className,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  function outside(dialog: HTMLDialogElement, x: number, y: number) {
    const bounds = dialog.getBoundingClientRect();
    return x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom;
  }
  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby="modal-title"
      onCancel={event => {
        event.preventDefault();
        close();
      }}
      onPointerDown={event => {
        backdropPress.current =
          event.target === event.currentTarget && outside(event.currentTarget, event.clientX, event.clientY);
      }}
      onClick={event => {
        if (
          backdropPress.current &&
          event.target === event.currentTarget &&
          outside(event.currentTarget, event.clientX, event.clientY)
        )
          close();
        backdropPress.current = false;
      }}
    >
      <div className="modal-header">
        <h2 id="modal-title">{title}</h2>
        <button className="icon-button" onClick={close} aria-label="סגירה">
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}

const deviceModes = [
  { Icon: CircleGauge, tone: 'running' },
  { Icon: Snowflake, tone: 'cool' },
  { Icon: Droplet, tone: 'running' },
  { Icon: Fan, tone: 'running' },
  { Icon: Sun, tone: 'heat' },
];

function cardStatus(d: Device, connected: boolean) {
  if (!connected) return { tone: 'offline', label: 'אין חיבור לשירות', Icon: Power };
  if (!d.online) return { tone: 'offline', label: 'לא זמין', Icon: Power };
  if (d.state.power === 0) return { tone: 'off', label: 'כבוי', Icon: Power };
  if (d.state.power !== 1) return { tone: 'unknown', label: 'מצב לא ידוע', Icon: CircleGauge };
  if (typeof d.state.mode === 'number' && deviceModes[d.state.mode]) {
    return { ...deviceModes[d.state.mode], label: `פועל · ${modes[d.state.mode]}` };
  }
  return { tone: 'running', label: 'פועל', Icon: Fan };
}

function DeviceStatus({ device, connected = true }: { device: Device; connected?: boolean }) {
  const { label, Icon } = cardStatus(device, connected);
  return (
    <span className="device-status">
      <Icon size={15} aria-hidden="true" />
      {label}
    </span>
  );
}

function ReadingDetails({ device: d, outdoor = false }: { device: Device; outdoor?: boolean }) {
  return (
    <div className="reading-details">
      {d.state.room !== undefined && (
        <span className="reading-item">
          <Thermometer size={19} aria-hidden="true" />
          <span>
            בחדר <bdi>{String(d.state.room)}°</bdi>
          </span>
        </span>
      )}
      {outdoor && d.state.outdoor !== undefined && (
        <span className="reading-item">
          <Sun size={19} aria-hidden="true" />
          <span>
            בחוץ <bdi>{String(d.state.outdoor)}°</bdi>
          </span>
        </span>
      )}
      {d.state.fan !== undefined && (
        <span className="reading-item">
          <Fan size={19} aria-hidden="true" />
          <span>
            מפוח · <bdi>{fans[Number(d.state.fan)] || '—'}</bdi>
          </span>
        </span>
      )}
    </div>
  );
}

export function TemperatureStepper({
  device,
  disabled,
  control,
  open,
}: {
  device: Device;
  disabled: boolean;
  control: (action: Action) => void;
  open?: () => void;
}) {
  const temperature = typeof device.state.temperature === 'number' ? device.state.temperature : undefined;
  const unit = device.state.fahrenheit ? '°F' : '°';
  const adjustable = device.capabilities.includes('temperature') && !device.state.fahrenheit;
  const min = 16,
    max = 30;
  const value =
    temperature !== undefined && Number.isInteger(temperature) && temperature >= min && temperature <= max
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
  return (
    <div
      className={open ? 'card-setpoint' : 'setpoint'}
      role="group"
      dir="ltr"
      aria-label={`טמפרטורת יעד · ${device.name}`}
    >
      {open ? (
        <button type="button" className="temperature" onClick={open}>
          {reading}
        </button>
      ) : (
        <div className="temperature">{reading}</div>
      )}
      {adjustable && (
        <div className="temperature-actions">
          <button
            type="button"
            className="icon-button temperature-step"
            disabled={disabled || value === undefined || value <= min}
            onClick={() => {
              if (value !== undefined) control({ temperature: value - 1 });
            }}
            aria-label="הורדת טמפרטורה"
          >
            <Minus size={21} />
          </button>
          <button
            type="button"
            className="icon-button temperature-step"
            disabled={disabled || value === undefined || value >= max}
            onClick={() => {
              if (value !== undefined) control({ temperature: value + 1 });
            }}
            aria-label="העלאת טמפרטורה"
          >
            <Plus size={21} />
          </button>
        </div>
      )}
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
  shortcut = false,
}: {
  device: Device;
  list: boolean;
  connected: boolean;
  pending: boolean;
  control: (action: Action) => void;
  show?: () => void;
  showSchedules?: () => void;
  favorite?: () => void;
  scheduling: Schedule[];
  shortcut?: boolean;
  move?: (direction: number) => void;
}) {
  const active = d.state.power === 1;
  const { tone } = cardStatus(d, connected);
  const next = scheduling.filter(s => s.next).sort((a, b) => Number(a.next) - Number(b.next))[0];
  const disabled = viewOnlyPage() || !connected || !d.online || pending;
  return (
    <article
      className={`device-card${list ? ' compact' : ''}${shortcut ? ' climate-shortcut-card' : ''}`}
      data-tone={tone}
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
        if (show && event.target instanceof Element && !event.target.closest('button, a, .card-setpoint')) show();
      }}
    >
      <div className="device-top">
        <div className="device-identity">
          <span className="device-avatar" aria-hidden="true">
            <Wind size={22} />
          </span>
          {show ? (
            <button type="button" className="device-name" title={d.name} onClick={show}>
              <strong>{d.name}</strong>
              <small>{d.area || 'ללא אזור'}</small>
            </button>
          ) : (
            <div className="device-name">
              <strong title={d.name}>{d.name}</strong>
              <small>{d.area || 'ללא אזור'}</small>
            </div>
          )}
        </div>
        {favorite && (
          <button
            type="button"
            className="icon-button star with-tooltip"
            aria-label={d.favorite ? 'הסרה ממועדפים' : 'הוספה למועדפים'}
            aria-pressed={d.favorite}
            onClick={favorite}
          >
            <Star size={17} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="device-readings">
        <div className="device-hero">
          <div className="hero-top">
            <DeviceStatus device={d} connected={connected} />
            <button
              type="button"
              className={`power device-glyph${active && connected && d.online ? ' on' : ''}`}
              aria-label={`${active ? 'כיבוי' : 'הפעלה'} ${d.name}`}
              aria-pressed={connected && d.online && (d.state.power === 0 || d.state.power === 1) ? active : undefined}
              onClick={() => control({ power: active ? 0 : 1 })}
              disabled={
                disabled ||
                !d.capabilities.includes('power') ||
                (shortcut && d.state.power !== 0 && d.state.power !== 1)
              }
            >
              <Power size={20} aria-hidden="true" />
            </button>
          </div>
          <TemperatureStepper device={d} disabled={disabled} control={control} open={show} />
        </div>
        <div className="card-metrics">
          <div className="connection-line">
            <i className={connected && d.online ? 'live-dot' : 'offline-dot'} aria-hidden="true" />
            <span>
              {!connected
                ? 'נתונים אחרונים · שירות מנותק'
                : d.online
                  ? 'מחובר'
                  : d.last_seen
                    ? `נראה לאחרונה ${clock(d.last_seen, true)}`
                    : 'נתונים אחרונים'}
            </span>
            {pending && (
              <span className="pending-caption" role="status">
                שולח פקודה…
              </span>
            )}
          </div>
          {d.state.room === undefined && d.state.fan === undefined ? (
            <span className="reading-empty">אין נתוני חדר או מפוח</span>
          ) : (
            <ReadingDetails device={d} />
          )}
        </div>
      </div>
      {!shortcut && (
        <div className="device-bottom">
          <button className="schedule-link" onClick={showSchedules}>
            <Clock3 size={16} />
            <span className="schedule-label">
              {next && next.next ? `${actionLabel(next.next_action)} · ${clock(next.next)}` : 'תזמונים מקומיים'}
            </span>
            <span className="count">{scheduling.filter(s => s.enabled && s.next).length}</span>
          </button>
          <button className="detail-link" onClick={show}>
            שליטה מלאה <ArrowUpLeft size={17} aria-hidden="true" />
          </button>
        </div>
      )}
    </article>
  );
}

const switches = {
  sleep: { label: 'שינה', Icon: Moon },
  display: { label: 'תצוגה', Icon: Lightbulb },
  energy: { label: 'חיסכון', Icon: Leaf },
  xfan: { label: 'X-Fan', Icon: Fan },
  air: { label: 'אוויר', Icon: Wind },
  ifeel: { label: 'I-Feel', Icon: Thermometer },
  lock: { label: 'נעילה', Icon: Lock },
};

function SwingPicker({
  axis,
  selected,
  disabled,
  change,
}: {
  axis: 'vertical' | 'horizontal';
  selected: number;
  disabled: boolean;
  change: (value: number) => void;
}) {
  const isVertical = axis === 'vertical';
  const labels = isVertical ? verticalSwing : horizontalSwing;
  const Swing = isVertical ? MoveVertical : MoveHorizontal;
  const selection = !labels[selected] ? -1 : selected < 2 ? selected : selected < 7 ? 2 : 3;
  const modes = [
    { label: 'ברירת מחדל', icon: Minus, value: 0 },
    { label: 'סריקה מלאה', icon: Swing, value: 1 },
    { label: 'זווית קבועה', icon: Crosshair, value: selection === 3 ? selected - 5 : 4 },
    { label: 'סריקה חלקית', icon: ScanLine, value: selection === 2 ? selected + 5 : 9 },
  ];
  const first = selection === 3 ? 7 : 2;
  return (
    <fieldset className="mode-picker swing-picker" disabled={disabled}>
      <legend>{isVertical ? 'תריס אנכי' : 'תריס אופקי'}</legend>
      <div className="swing-modes" data-axis={axis}>
        {modes.slice(0, isVertical ? 4 : 3).map(({ label, icon: Icon, value }, index) => (
          <button
            type="button"
            key={label}
            aria-pressed={selection === index}
            onClick={() => {
              if (selection !== index) change(value);
            }}
          >
            <Icon size={17} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      {selection >= 2 && labels[selected] && (
        <div className="swing-position">
          <div
            className="swing-steps"
            role="group"
            aria-label={selection === 3 ? 'טווח סריקה' : 'זווית התריס'}
            dir="ltr"
          >
            {labels.slice(first, first + 5).map((label, index) => {
              const value = first + index;
              return (
                <button
                  type="button"
                  key={value}
                  aria-pressed={selected === value}
                  title={label}
                  aria-label={label}
                  onClick={() => {
                    if (selected !== value) change(value);
                  }}
                >
                  <span aria-hidden="true" />
                </button>
              );
            })}
          </div>
          <div className="swing-labels" dir="ltr">
            <span>{isVertical ? 'למעלה' : 'שמאל'}</span>
            <b dir="auto">{labels[selected]}</b>
            <span>{isVertical ? 'למטה' : 'ימין'}</span>
          </div>
        </div>
      )}
    </fieldset>
  );
}

export function DeviceControl({
  d,
  pending,
  control,
  save,
  close,
}: {
  d: Device;
  pending: boolean;
  control: (action: Action) => void;
  save?: (details: Pick<Device, 'name' | 'area' | 'favorite'>) => Promise<unknown>;
  close: () => void;
}) {
  const supports = (key: string) => d.capabilities.includes(key);
  const disabled = viewOnlyPage() || pending || !d.online;
  const [name, setName] = useState(d.name);
  const [area, setArea] = useState(d.area);
  const { tone } = cardStatus(d, true);
  const active = d.state.power === 1;
  return (
    <Modal title={d.name} close={close} className="climate-dialog">
      <div className="climate-control" data-tone={tone} aria-busy={pending}>
        <section className="control-overview" aria-label="מצב המזגן">
          <div className="control-hero">
            <div className="control-head">
              <div>
                <p>
                  <i className={d.online ? 'live-dot' : 'offline-dot'} />{' '}
                  {d.online ? 'מחובר ברשת המקומית' : 'נתונים אחרונים · לא זמין'}
                </p>
                {d.area && <p>{d.area}</p>}
              </div>
              <button
                className={`power${active && d.online ? ' on' : ''}`}
                disabled={disabled || !supports('power')}
                onClick={() => control({ power: active ? 0 : 1 })}
                aria-label="הפעלה או כיבוי"
                aria-pressed={d.online && (d.state.power === 0 || d.state.power === 1) ? active : undefined}
              >
                <Power size={24} aria-hidden="true" />
              </button>
            </div>
            <DeviceStatus device={d} />
            {(supports('temperature') || typeof d.state.temperature === 'number') && (
              <TemperatureStepper device={d} disabled={disabled} control={control} />
            )}
            {pending && (
              <span className="pending-caption" role="status">
                שולח פקודה…
              </span>
            )}
          </div>
          <ReadingDetails device={d} outdoor />
          {d.state.timer_on || d.state.timer_off ? (
            <p className="note control-note">
              <Clock3 size={17} aria-hidden="true" /> טיימר פנימי פעיל
              {d.state.timer_on && d.state.timer_on_minutes ? ` · הפעלה בעוד ${d.state.timer_on_minutes} דקות` : ''}
              {d.state.timer_off && d.state.timer_off_minutes ? ` · כיבוי בעוד ${d.state.timer_off_minutes} דקות` : ''}
            </p>
          ) : null}
          {d.state.fault !== undefined && String(d.state.fault) !== '0' && (
            <p className="note control-note fault">
              קוד תקלה <bdi>{String(d.state.fault)}</bdi>
            </p>
          )}
        </section>
        <div className="control-options">
          <div className="control-options-heading">
            <h3>שליטה במזגן</h3>
            <p>מצב עבודה, זרימת אוויר ופונקציות נוספות</p>
          </div>
          {supports('mode') && (
            <fieldset className="mode-picker mode-tiles" disabled={disabled}>
              <legend>מצב עבודה</legend>
              {modes.map((label, value) => {
                const { Icon } = deviceModes[value];
                return (
                  <button
                    key={value}
                    data-mode={deviceModes[value].tone}
                    aria-pressed={d.state.mode === value}
                    onClick={() => control({ mode: value })}
                  >
                    <Icon size={20} aria-hidden="true" />
                    {label}
                  </button>
                );
              })}
            </fieldset>
          )}
          {['fan', 'quiet', 'turbo'].some(supports) && (
            <fieldset className="mode-picker fan-picker" disabled={disabled}>
              <legend>מהירות מפוח</legend>
              {supports('fan') && (
                <div className="fan-steps">
                  {fans.map((label, value) => (
                    <button
                      key={value}
                      aria-pressed={d.state.fan === value}
                      onClick={() => control({ fan: value })}
                      aria-label={value ? `מהירות ${label}` : label}
                      title={value ? `מהירות ${label}` : label}
                    >
                      {value === 0 ? (
                        <Fan size={18} aria-hidden="true" />
                      ) : (
                        <span className="fan-bars" aria-hidden="true">
                          {[1, 2, 3, 4, 5].map(bar => (
                            <i key={bar} style={{ height: 2 + bar * 2 }} data-filled={bar <= value} />
                          ))}
                        </span>
                      )}
                      <span>{value ? label : 'אוטו׳'}</span>
                    </button>
                  ))}
                </div>
              )}
              {(supports('quiet') || supports('turbo')) && (
                <div className="fan-extras">
                  {supports('quiet') && (
                    <button
                      aria-pressed={Boolean(d.state.quiet)}
                      onClick={() => control({ quiet: d.state.quiet ? 0 : 2 })}
                    >
                      <Headphones size={16} aria-hidden="true" />
                      שקט
                    </button>
                  )}
                  {supports('turbo') && (
                    <button
                      aria-pressed={Boolean(d.state.turbo)}
                      onClick={() => control({ turbo: d.state.turbo ? 0 : 1 })}
                    >
                      <Zap size={16} aria-hidden="true" />
                      טורבו
                    </button>
                  )}
                </div>
              )}
            </fieldset>
          )}
          {(['vertical', 'horizontal'] as const).filter(supports).map(axis => (
            <SwingPicker
              key={axis}
              axis={axis}
              selected={Number(d.state[axis])}
              disabled={disabled}
              change={value => control({ [axis]: value })}
            />
          ))}
          {(supports('health') || Object.keys(switches).some(supports)) && (
            <fieldset className="mode-picker feature-tiles" disabled={disabled}>
              <legend>פונקציות נוספות</legend>
              {supports('health') && (
                <button aria-pressed={d.state.health === 1} onClick={() => control({ health: d.state.health ? 0 : 1 })}>
                  <Leaf size={17} aria-hidden="true" />
                  מצב בריאות
                </button>
              )}
              {Object.entries(switches)
                .filter(([key]) => supports(key))
                .map(([key, { label, Icon }]) => (
                  <button
                    key={key}
                    aria-pressed={Boolean(d.state[key])}
                    onClick={() => control({ [key]: d.state[key] ? 0 : 1 })}
                  >
                    <Icon size={18} aria-hidden="true" />
                    {label}
                  </button>
                ))}
            </fieldset>
          )}
        </div>
      </div>
      {save && (
        <section className="device-edit-section" aria-label="פרטי המזגן">
          <h3>פרטי המזגן</h3>
          <form
            className="form-columns device-edit"
            onSubmit={e => {
              e.preventDefault();
              void save({ name, area, favorite: d.favorite });
            }}
          >
            <label>
              שם המזגן
              <input required maxLength={80} value={name} onChange={e => setName(e.target.value)} />
            </label>
            <label>
              חדר, קומה או אזור
              <input maxLength={80} value={area} onChange={e => setArea(e.target.value)} />
            </label>
            <button className="secondary">שמירת פרטים</button>
          </form>
        </section>
      )}
    </Modal>
  );
}

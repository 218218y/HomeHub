import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Clock3,
  Crosshair,
  Fan,
  Headphones,
  Leaf,
  Lightbulb,
  Lock,
  Minus,
  Moon,
  MoveHorizontal,
  MoveVertical,
  ScanLine,
  Thermometer,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import { fans, modes, horizontalSwing, verticalSwing, type Action, type Device } from './api';
import { viewOnlyPage } from '../../../shared/ui/react/device-client';
import { climateModes } from '../../../shared/ui/react/climate-mode.mts';
import { deviceState, DeviceStatus, modeIcons, PowerButton, ReadingDetails } from './DeviceCard';
import { TemperatureDial } from './TemperatureDial';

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
  const { tone } = deviceState(d, true);
  return (
    <Modal title={d.name} close={close} className="climate-dialog">
      <div className="climate-control" data-climate={tone} aria-busy={pending}>
        <section className="control-overview" aria-label="מצב המזגן">
          <div className="control-hero climate-surface">
            <div className="control-head">
              <div>
                <p>
                  <i className={d.online ? 'live-dot' : 'offline-dot'} />{' '}
                  {d.online ? 'מחובר ברשת המקומית' : 'נתונים אחרונים · לא זמין'}
                </p>
                {d.area && <p>{d.area}</p>}
              </div>
              <PowerButton device={d} label="הפעלה או כיבוי" disabled={disabled} control={control} />
            </div>
            <TemperatureDial device={d} disabled={disabled} pending={pending} control={control}>
              <DeviceStatus device={d} pending={pending} />
            </TemperatureDial>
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
              {modeIcons.map((Icon, value) => (
                <button
                  key={value}
                  data-climate={climateModes[value]}
                  aria-pressed={d.state.mode === value}
                  onClick={() => control({ mode: value })}
                >
                  <Icon size={20} aria-hidden="true" />
                  {modes[value]}
                </button>
              ))}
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

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpLeft, CircleGauge, Clock3, Crosshair, Droplet, Fan, Headphones, Leaf, Minus, MoveHorizontal, MoveVertical, Plus, Power, ScanLine, Snowflake, Star, Sun, Thermometer, X, Zap } from 'lucide-react';
import { actionLabel, clock, fans, modes, type Action, type Device, type Schedule } from './api';

export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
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
  return <dialog ref={ref} aria-labelledby="modal-title" onCancel={event => { event.preventDefault(); close(); }}
    onPointerDown={event => { backdropPress.current = event.target === event.currentTarget && outside(event.currentTarget, event.clientX, event.clientY); }}
    onClick={event => {
      if (backdropPress.current && event.target === event.currentTarget && outside(event.currentTarget, event.clientX, event.clientY)) close();
      backdropPress.current = false;
    }}>
    <div className="modal-header"><h2 id="modal-title">{title}</h2><button className="icon-button" onClick={close} aria-label="סגירה"><X /></button></div>
    {children}
  </dialog>;
}

const deviceModes = [
  { Icon: CircleGauge, tone: 'running' }, { Icon: Snowflake, tone: 'cool' }, { Icon: Droplet, tone: 'running' },
  { Icon: Fan, tone: 'running' }, { Icon: Sun, tone: 'heat' },
];

function cardStatus(d: Device, connected: boolean) {
  if (!connected) return { tone: 'offline', label: 'אין חיבור לשירות' };
  if (!d.online) return { tone: 'offline', label: 'לא זמין' };
  if (d.state.power === 0) return { tone: 'off', label: 'כבוי' };
  if (d.state.power !== 1) return { tone: 'unknown', label: 'מצב לא ידוע' };
  if (typeof d.state.mode === 'number' && deviceModes[d.state.mode]) {
    return { tone: deviceModes[d.state.mode].tone, label: `פועל · ${modes[d.state.mode]}` };
  }
  return { tone: 'running', label: 'פועל' };
}

function TemperatureStepper({ device, disabled, control, open }: {
  device: Device; disabled: boolean; control: (action: Action) => void; open?: () => void;
}) {
  const temperature = typeof device.state.temperature === 'number' ? device.state.temperature : undefined;
  const unit = device.state.fahrenheit ? '°F' : '°';
  const adjustable = device.capabilities.includes('temperature') && !device.state.fahrenheit;
  const min = 16, max = 30;
  const value = temperature !== undefined && Number.isInteger(temperature) && temperature >= min && temperature <= max
    ? temperature : undefined;
  const reading = <><bdi>{temperature === undefined ? '—' : `${temperature}${unit}`}</bdi><small>טמפרטורת יעד</small></>;
  return <div className={open ? 'card-setpoint' : 'setpoint'} role="group" aria-label={`טמפרטורת יעד · ${device.name}`}>
    {adjustable && <button type="button" className="icon-button temperature-step with-tooltip" disabled={disabled || value === undefined || value <= min}
      onClick={() => { if (value !== undefined) control({ temperature: value - 1 }); }} aria-label="הורדת טמפרטורה"><Minus size={20} /></button>}
    {open ? <button type="button" className="temperature" onClick={open}>{reading}</button> : <div className="temperature">{reading}</div>}
    {adjustable && <button type="button" className="icon-button temperature-step with-tooltip" disabled={disabled || value === undefined || value >= max}
      onClick={() => { if (value !== undefined) control({ temperature: value + 1 }); }} aria-label="העלאת טמפרטורה"><Plus size={20} /></button>}
  </div>;
}

export function DeviceCard({ device: d, list, connected, pending, control, show, showSchedules, favorite, scheduling, move }: {
  device: Device; list: boolean; connected: boolean; pending: boolean; control: (action: Action) => void; show: () => void;
  showSchedules: () => void; favorite: () => void; scheduling: Schedule[];
  move?: (direction: number) => void;
}) {
  const active = d.state.power === 1;
  const { tone, label } = cardStatus(d, connected);
  const next = scheduling.filter(s => s.next).sort((a, b) => Number(a.next) - Number(b.next))[0];
  const disabled = !connected || !d.online || pending;
  return <article className={`device-card${list ? ' compact' : ''}`} data-tone={tone} data-id={d.id}
    tabIndex={move ? 0 : undefined} aria-label={d.name} aria-keyshortcuts={move ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
    onKeyDown={event => {
      if (!move || event.target !== event.currentTarget || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      move(event.key === 'ArrowUp' ? -1 : 1);
    }}
    onClick={event => {
      if (event.target instanceof Element && !event.target.closest('button, a, .card-setpoint')) show();
    }}>
    <div className="device-top">
      <div className="device-identity">
        <button type="button" className={`power device-glyph with-tooltip${active && connected && d.online ? ' on' : ''}`} aria-label={`${active ? 'כיבוי' : 'הפעלה'} ${d.name}`}
          onClick={() => control({ power: active ? 0 : 1 })} disabled={disabled || !d.capabilities.includes('power')}><Power size={20} aria-hidden="true" /></button>
        <button type="button" className="device-name" onClick={show}>
          <strong>{d.name}</strong><small><i className={d.online ? 'live-dot' : 'offline-dot'} />{d.online ? d.area || 'מחובר' : d.last_seen ? `נראה לאחרונה ${clock(d.last_seen, true)}` : 'לא זמין'}</small>
        </button>
      </div>
      <button type="button" className="icon-button star with-tooltip" aria-label={d.favorite ? 'הסרה ממועדפים' : 'הוספה למועדפים'} aria-pressed={d.favorite} onClick={favorite}><Star size={16} aria-hidden="true" /></button>
    </div>
    <div className="device-readings">
      <TemperatureStepper device={d} disabled={disabled} control={control} open={show} />
      <div className="reading-details">
        <span className="device-status">{label}</span>
        {d.state.room !== undefined && <span><Thermometer size={15} /><bdi>{String(d.state.room)}°</bdi> בחדר</span>}
        {d.state.fan !== undefined && <span><Fan size={15} />{fans[Number(d.state.fan)] || '—'}</span>}
      </div>
    </div>
    <div className="device-bottom">
      <button className="schedule-link" onClick={showSchedules}><Clock3 size={16} />
        {next && next.next ? `${actionLabel(next.next_action)} · ${clock(next.next)}` : 'תזמונים מקומיים'}
        <span className="count">{scheduling.filter(s => s.enabled && s.next).length}</span></button>
      <button className="detail-link" onClick={show}>שליטה מלאה <ArrowUpLeft size={15} /></button>
    </div>
  </article>;
}

const switches = { sleep: 'שינה', display: 'תצוגה', energy: 'חיסכון',
  xfan: 'X-Fan', air: 'אוויר', ifeel: 'I-Feel', lock: 'נעילה' };
const horizontal = ['ברירת מחדל', 'תנועה מלאה', 'שמאל קיצוני', 'שמאל', 'מרכז', 'ימין', 'ימין קיצוני'];
const vertical = ['ברירת מחדל', 'תנועה מלאה', 'עליון', 'עליון־אמצעי', 'מרכז', 'תחתון־אמצעי', 'תחתון',
  'תנועה עליונה', 'תנועה מרכזית־עליונה', 'תנועה מרכזית', 'תנועה מרכזית־תחתונה', 'תנועה תחתונה'];

function SwingPicker({ axis, selected, disabled, change }: {
  axis: 'vertical' | 'horizontal'; selected: number; disabled: boolean; change: (value: number) => void;
}) {
  const isVertical = axis === 'vertical';
  const labels = isVertical ? vertical : horizontal;
  const Swing = isVertical ? MoveVertical : MoveHorizontal;
  const selection = !labels[selected] ? -1 : selected < 2 ? selected : selected < 7 ? 2 : 3;
  const modes = [
    { label: 'ברירת מחדל', icon: Minus, value: 0 },
    { label: 'סריקה מלאה', icon: Swing, value: 1 },
    { label: 'זווית קבועה', icon: Crosshair, value: selection === 3 ? selected - 5 : 4 },
    { label: 'סריקה חלקית', icon: ScanLine, value: selection === 2 ? selected + 5 : 9 },
  ];
  const first = selection === 3 ? 7 : 2;
  return <fieldset className="mode-picker swing-picker" disabled={disabled}>
    <legend>{isVertical ? 'תריס אנכי' : 'תריס אופקי'}</legend>
    <div className="swing-modes" data-axis={axis}>
      {modes.slice(0, isVertical ? 4 : 3).map(({ label, icon: Icon, value }, index) =>
        <button type="button" key={label} aria-pressed={selection === index} onClick={() => {
          if (selection !== index) change(value);
        }}><Icon size={17} aria-hidden="true" />{label}</button>)}
    </div>
    {selection >= 2 && labels[selected] && <div className="swing-position">
      <div className="swing-steps" role="group" aria-label={selection === 3 ? 'טווח סריקה' : 'זווית התריס'} dir="ltr">
        {labels.slice(first, first + 5).map((label, index) => {
          const value = first + index;
          return <button type="button" key={value} aria-pressed={selected === value} title={label} aria-label={label}
            onClick={() => { if (selected !== value) change(value); }}><span aria-hidden="true" /></button>;
        })}
      </div>
      <div className="swing-labels" dir="ltr"><span>{isVertical ? 'למעלה' : 'שמאל'}</span><b dir="auto">{labels[selected]}</b><span>{isVertical ? 'למטה' : 'ימין'}</span></div>
    </div>}
  </fieldset>;
}

export function DeviceControl({ d, pending, control, save, close }: {
  d: Device; pending: boolean; control: (action: Action) => void;
  save: (details: Pick<Device, 'name' | 'area' | 'favorite'>) => Promise<unknown>; close: () => void;
}) {
  const supports = (key: string) => d.capabilities.includes(key);
  const disabled = pending || !d.online;
  const [name, setName] = useState(d.name);
  const [area, setArea] = useState(d.area);
  return <Modal title={d.name} close={close}>
    <div className="control-head"><div><p><i className={d.online ? 'live-dot' : 'offline-dot'} /> {d.online ? 'מחובר ברשת המקומית' : 'לא זמין'}</p>
      {d.state.room !== undefined && <p>בחדר <bdi>{String(d.state.room)}°</bdi>{d.state.outdoor !== undefined && <> · בחוץ <bdi>{String(d.state.outdoor)}°</bdi></>}</p>}</div>
      <button className={`power ${d.state.power ? 'on' : ''}`} disabled={disabled} onClick={() => control({ power: d.state.power ? 0 : 1 })} aria-label="הפעלה או כיבוי"><Power /></button></div>
    {supports('temperature') && <TemperatureStepper device={d} disabled={disabled} control={control} />}
    {supports('mode') && <fieldset className="mode-picker mode-tiles" disabled={disabled}>
      <legend>מצב עבודה</legend>
      {modes.map((label, value) => {
        const { Icon } = deviceModes[value];
        return <button key={value} aria-pressed={d.state.mode === value} onClick={() => control({ mode: value })}><Icon size={20} aria-hidden="true" />{label}</button>;
      })}
    </fieldset>}
    {['fan', 'quiet', 'turbo'].some(supports) && <fieldset className="mode-picker" disabled={disabled}>
      <legend>מהירות מפוח</legend>
      {supports('fan') && <div className="fan-steps">
        {fans.map((label, value) => <button key={value} aria-pressed={d.state.fan === value} onClick={() => control({ fan: value })}
          aria-label={value ? `מהירות ${label}` : label} title={value ? `מהירות ${label}` : label}>
          {value === 0 ? <Fan size={18} aria-hidden="true" /> : <span className="fan-bars" aria-hidden="true">
            {[1, 2, 3, 4, 5].map(bar => <i key={bar} style={{ height: 2 + bar * 2 }} data-filled={bar <= value} />)}
          </span>}
          <span>{value ? label : 'אוטו׳'}</span>
        </button>)}
      </div>}
      {supports('quiet') && <button aria-pressed={Boolean(d.state.quiet)} onClick={() => control({ quiet: d.state.quiet ? 0 : 2 })}><Headphones size={16} aria-hidden="true" />שקט</button>}
      {supports('turbo') && <button aria-pressed={Boolean(d.state.turbo)} onClick={() => control({ turbo: d.state.turbo ? 0 : 1 })}><Zap size={16} aria-hidden="true" />טורבו</button>}
    </fieldset>}
    {(['vertical', 'horizontal'] as const).filter(supports).map(axis => <SwingPicker key={axis}
      axis={axis} selected={Number(d.state[axis])} disabled={disabled} change={value => control({ [axis]: value })} />)}
    {(supports('health') || Object.keys(switches).some(supports)) && <fieldset className="mode-picker" disabled={disabled}><legend>פונקציות נוספות</legend>
      {supports('health') && <button aria-pressed={d.state.health === 1} onClick={() => control({ health: d.state.health ? 0 : 1 })}><Leaf size={17} aria-hidden="true" />מצב בריאות</button>}
      {Object.entries(switches).filter(([key]) => supports(key)).map(([key, label]) =>
        <button key={key} aria-pressed={Boolean(d.state[key])} onClick={() => control({ [key]: d.state[key] ? 0 : 1 })}>{label}</button>)}
    </fieldset>}
    {(d.state.timer_on || d.state.timer_off) ? <p className="note">טיימר פנימי פעיל
      {d.state.timer_on && d.state.timer_on_minutes ? ` · הפעלה בעוד ${d.state.timer_on_minutes} דקות` : ''}
      {d.state.timer_off && d.state.timer_off_minutes ? ` · כיבוי בעוד ${d.state.timer_off_minutes} דקות` : ''}</p> : null}
    {d.state.fault !== undefined && String(d.state.fault) !== '0' && <p className="note">קוד תקלה <bdi>{String(d.state.fault)}</bdi></p>}
    <form className="form-columns device-edit" onSubmit={e => { e.preventDefault(); void save({ name, area, favorite: d.favorite }); }}>
      <label>שם המזגן<input required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
      <label>חדר, קומה או אזור<input maxLength={80} value={area} onChange={e => setArea(e.target.value)} /></label>
      <button className="secondary">שמירת פרטים</button>
    </form>
  </Modal>;
}

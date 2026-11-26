import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, ArrowUp, ArrowUpLeft, CircleDot, CircleGauge, Clock3, Droplet, Fan, GripVertical, Headphones, Leaf, Minus, MoveHorizontal, MoveVertical, Plus, Power, Snowflake, Sparkles, Star, Sun, Thermometer, X, Zap } from 'lucide-react';
import { actionLabel, clock, fans, modes, type Action, type Device, type Schedule } from './api';

export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return <dialog ref={ref} aria-labelledby="modal-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-header"><h2 id="modal-title">{title}</h2><button className="icon-button" onClick={close} aria-label="סגירה"><X /></button></div>
    {children}
  </dialog>;
}

export function DeviceCard({ device: d, list, pending, power, show, showSchedules, favorite, scheduling, reorder }: {
  device: Device; list: boolean; pending: boolean; power: () => void; show: () => void;
  showSchedules: () => void; favorite: () => void; scheduling: Schedule[];
  reorder: { start: () => void; drop: () => void; move: (direction: number) => void } | null;
}) {
  const active = d.state.power === 1;
  const ModeIcon = modeIcons[Number(d.state.mode)] ?? Snowflake;
  const next = scheduling.filter(s => s.next).sort((a, b) => Number(a.next) - Number(b.next))[0];
  const unit = d.state.fahrenheit ? '°F' : '°';
  return <article className={`device-card ${list ? 'compact' : ''} ${!d.online ? 'offline' : ''}`}
    data-tone={active && d.online ? d.state.mode === 4 ? 'warm' : 'cool' : 'idle'}
    onDragOver={e => { if (reorder) e.preventDefault(); }} onDrop={reorder?.drop}>
    <div className="device-top">
      <button className="device-name" onClick={show}>
        <span className="device-glyph"><ModeIcon size={23} /></span>
        <span><strong>{d.name}</strong><small><i className={d.online ? 'live-dot' : 'offline-dot'} />{d.online ? d.area || 'מחובר' : d.last_seen ? `נראה לאחרונה ${clock(d.last_seen, true)}` : 'לא זמין'}</small></span>
      </button>
      <div className="device-tools">
        {reorder && <button className="icon-button drag" draggable onDragStart={e => { e.dataTransfer.setData('text/plain', d.id); reorder.start(); }}
          onKeyDown={e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); reorder.move(e.key === 'ArrowUp' ? -1 : 1); } }}
          aria-label="שינוי סדר באמצעות גרירה או מקשי החצים" title="שינוי סדר"><GripVertical size={17} /></button>}
        <button className="icon-button star" aria-label={d.favorite ? 'הסרה ממועדפים' : 'הוספה למועדפים'} aria-pressed={d.favorite} onClick={favorite}><Star size={16} /></button>
        <button className={`power ${active ? 'on' : ''}`} aria-label={`${active ? 'כיבוי' : 'הפעלה'} ${d.name}`} onClick={power} disabled={!d.online || pending}><Power size={19} /></button>
      </div>
    </div>
    <div className="device-readings">
      <button className="temperature" onClick={show} title="טמפרטורת יעד"><bdi>{d.state.temperature === undefined ? '—' : `${d.state.temperature}${unit}`}</bdi><small>טמפרטורת יעד</small></button>
      <div className="reading-details">
        <span><ModeIcon size={15} />{active ? modes[Number(d.state.mode)] || 'פועל' : d.state.power === 0 ? 'כבוי' : 'מצב לא ידוע'}</span>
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

const modeIcons = [CircleGauge, Snowflake, Droplet, Fan, Sun];
const switches = { sleep: 'שינה', display: 'תצוגה', energy: 'חיסכון',
  xfan: 'X-Fan', air: 'אוויר', ifeel: 'I-Feel', lock: 'נעילה' };
const horizontal = ['ברירת מחדל', 'תנועה מלאה', 'שמאל קיצוני', 'שמאל', 'מרכז', 'ימין', 'ימין קיצוני'];
const vertical = ['ברירת מחדל', 'תנועה מלאה', 'עליון', 'עליון־אמצעי', 'מרכז', 'תחתון־אמצעי', 'תחתון',
  'תנועה עליונה', 'תנועה מרכזית־עליונה', 'תנועה מרכזית', 'תנועה מרכזית־תחתונה', 'תנועה תחתונה'];
const angles = [-56, -28, 0, 28, 56];

function SwingPicker({ axis, selected, disabled, change }: {
  axis: 'vertical' | 'horizontal'; selected: number; disabled: boolean; change: (value: number) => void;
}) {
  const isVertical = axis === 'vertical';
  const labels = isVertical ? vertical : horizontal;
  const directions = (values: number[]) => values.map((value, index) => {
    const Icon = isVertical ? ArrowRight : ArrowUp;
    return <button type="button" key={value} title={labels[value]} aria-label={labels[value]} aria-pressed={selected === value} onClick={() => change(value)}>
      {value >= 7
        ? <span className="range-icon" aria-hidden="true"><ArrowRight size={12} style={{ rotate: `${angles[index] - 19}deg` }} /><ArrowRight size={12} style={{ rotate: `${angles[index] + 19}deg` }} /></span>
        : <Icon size={18} aria-hidden="true" style={{ rotate: `${angles[index]}deg` }} />}
    </button>;
  });
  const Swing = isVertical ? MoveVertical : MoveHorizontal;
  return <fieldset className="mode-picker swing-picker" disabled={disabled}>
    <legend>{isVertical ? 'תריס אנכי' : 'תריס אופקי'}</legend>
    <div className="swing-options">
      <div className="choice-row">
        <button type="button" aria-pressed={selected === 0} title={labels[0]} aria-label={labels[0]} onClick={() => change(0)}><CircleDot size={18} aria-hidden="true" /></button>
        <button type="button" aria-pressed={selected === 1} title={labels[1]} aria-label={labels[1]} onClick={() => change(1)}><Swing size={19} aria-hidden="true" /></button>
      </div>
      <div className="choice-row" dir="ltr">{directions([2, 3, 4, 5, 6])}</div>
      {isVertical && <div className="choice-row" dir="ltr">{directions([7, 8, 9, 10, 11])}</div>}
    </div>
    <small className="swing-selection">{labels[selected] ?? 'מצב לא ידוע'}</small>
  </fieldset>;
}

export function DeviceControl({ d, pending, feedback, control, save, close }: {
  d: Device; pending: boolean; feedback?: string; control: (action: Action) => void;
  save: (details: Pick<Device, 'name' | 'area' | 'favorite'>) => Promise<unknown>; close: () => void;
}) {
  const supports = (key: string) => d.capabilities.includes(key);
  const disabled = pending || !d.online;
  const temperature = Number(d.state.temperature);
  const [name, setName] = useState(d.name);
  const [area, setArea] = useState(d.area);
  return <Modal title={d.name} close={close}>
    <div className="control-head"><div><p><i className={d.online ? 'live-dot' : 'offline-dot'} /> {d.online ? 'מחובר ברשת המקומית' : 'לא זמין'}</p>
      {d.state.room !== undefined && <p>בחדר <bdi>{String(d.state.room)}°</bdi>{d.state.outdoor !== undefined && <> · בחוץ <bdi>{String(d.state.outdoor)}°</bdi></>}</p>}</div>
      <button className={`power ${d.state.power ? 'on' : ''}`} disabled={disabled} onClick={() => control({ power: d.state.power ? 0 : 1 })} aria-label="הפעלה או כיבוי"><Power /></button></div>
    {supports('temperature') && <div className="setpoint">
      <button className="icon-button" disabled={disabled || temperature <= 16} onClick={() => control({ temperature: temperature - 1 })} aria-label="הורדת טמפרטורה"><Minus /></button>
      <div><strong><bdi>{temperature}°</bdi></strong><small>טמפרטורת יעד</small></div>
      <button className="icon-button" disabled={disabled || temperature >= 30} onClick={() => control({ temperature: temperature + 1 })} aria-label="העלאת טמפרטורה"><Plus /></button>
    </div>}
    {supports('mode') && <fieldset className="mode-picker mode-tiles" disabled={disabled}>
      <legend>מצב עבודה</legend>
      {modes.map((label, value) => {
        const Icon = modeIcons[value];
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
    {(supports('health') || supports('clean') || Object.keys(switches).some(supports)) && <fieldset className="mode-picker" disabled={disabled}><legend>פונקציות נוספות</legend>
      {supports('health') && <button aria-pressed={d.state.health === 1} onClick={() => control({ health: d.state.health ? 0 : 1 })}><Leaf size={17} aria-hidden="true" />מצב בריאות</button>}
      {supports('clean') && <button aria-pressed={d.state.clean === 1} onClick={() => control({ clean: d.state.clean ? 0 : 1 })}><Sparkles size={17} aria-hidden="true" />ניקוי עצמי</button>}
      {Object.entries(switches).filter(([key]) => supports(key)).map(([key, label]) =>
        <button key={key} aria-pressed={Boolean(d.state[key])} onClick={() => control({ [key]: d.state[key] ? 0 : 1 })}>{label}</button>)}
    </fieldset>}
    <p className="note" role="status">{pending ? 'שולח פקודה וממתין לאימות…' : feedback}</p>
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

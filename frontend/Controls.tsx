import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpLeft, Clock3, Fan, GripVertical, Minus, Plus, Power, Snowflake, Star, Sun, Thermometer, Wind, X } from 'lucide-react';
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
  const ModeIcon = d.state.mode === 4 ? Sun : d.state.mode === 3 ? Wind : Snowflake;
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

const switches: Record<string, string> = {
  turbo: 'טורבו', quiet: 'שקט', sleep: 'שינה', display: 'תצוגה', energy: 'חיסכון',
  xfan: 'X-Fan', health: 'Health', air: 'אוויר', clean: 'ניקוי עצמי', ifeel: 'I-Feel', lock: 'נעילה',
};
const horizontal = ['ברירת מחדל', 'תנועה מלאה', 'שמאל קיצוני', 'שמאל', 'מרכז', 'ימין', 'ימין קיצוני'];
const vertical = ['ברירת מחדל', 'תנועה מלאה', 'עליון', 'עליון־אמצעי', 'מרכז', 'תחתון־אמצעי', 'תחתון',
  'תנועה עליונה', 'תנועה מרכזית־עליונה', 'תנועה מרכזית', 'תנועה מרכזית־תחתונה', 'תנועה תחתונה'];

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
    {(['mode', 'fan'] as const).map(key => supports(key) && <fieldset className="mode-picker" key={key} disabled={disabled}>
      <legend>{key === 'mode' ? 'מצב עבודה' : 'מהירות מפוח'}</legend>
      {(key === 'mode' ? modes : fans).map((label, value) => <button key={value} aria-pressed={d.state[key] === value} onClick={() => control({ [key]: value })}>{label}</button>)}
    </fieldset>)}
    <div className="form-columns">
      {(['vertical', 'horizontal'] as const).map(key => supports(key) && <label key={key}>{key === 'vertical' ? 'תריס אנכי' : 'תריס אופקי'}
        <select value={Number(d.state[key])} disabled={disabled} onChange={e => control({ [key]: Number(e.target.value) })}>
          {(key === 'vertical' ? vertical : horizontal).map((label, value) => <option key={value} value={value}>{label}</option>)}
        </select></label>)}
    </div>
    {Object.keys(switches).some(supports) && <fieldset className="mode-picker" disabled={disabled}><legend>פונקציות נוספות</legend>
      {Object.entries(switches).filter(([key]) => supports(key)).map(([key, label]) =>
        <button key={key} aria-pressed={Boolean(d.state[key])} onClick={() => control({ [key]: d.state[key] ? 0 : key === 'quiet' ? 2 : 1 })}>{label}</button>)}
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

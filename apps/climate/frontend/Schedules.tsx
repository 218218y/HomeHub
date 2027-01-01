import { scheduleTarget, versionQuery } from '../../../shared/ui/react/schedule-link.ts';
import { useState, type FormEvent } from 'react';
import { CalendarClock, CalendarDays, Copy, List, Pause, Play, Plus, SkipForward, Trash2 } from 'lucide-react';
import {
  actionLabel,
  clock,
  fans,
  modes,
  horizontalSwing,
  verticalSwing,
  operatingOptions,
  settingHints,
  status,
  wallInput,
  type Device,
  type Receipt,
  type Rule,
  type Schedule,
} from './api';
import { Hint } from '../../../shared/ui/react/Hint';
import { serviceNow } from '../../../shared/ui/react/service-clock.ts';
import { WeekdayPicker } from '../../../shared/ui/react/WeekdayPicker';
import { WholeNumberInput } from '../../../shared/ui/react/WholeNumberInput.tsx';
import { weekOrder, weekdayNames } from '../../../shared/ui/react/week';
import { Modal } from './Modal';

const kinds = { weekly: 'יומי או שבועי', once: 'חד־פעמי', range: 'טווח שעות', countdown: 'ספירה לאחור' } as const;
const settingKeys = ['mode', 'temperature', 'fan', 'vertical', 'horizontal', ...Object.keys(operatingOptions)];

export function ActionFields({
  action,
  set,
  allowed,
  range = false,
}: {
  action: Rule['action'];
  set: (a: Rule['action']) => void;
  allowed: string[];
  range?: boolean;
}) {
  function change(key: string, value: string) {
    const next = { ...action };
    if (value === '') delete next[key];
    else next[key] = Number(value);
    set(next);
  }
  const choices = (key: string, label: string, options: string[]) =>
    allowed.includes(key) && (
      <label key={key}>
        {label}
        <select aria-label={label} value={action[key] ?? ''} onChange={e => change(key, e.target.value)}>
          <option value="">לפי המזגן</option>
          {options.map((option, i) => (
            <option key={i} value={i}>
              {option}
            </option>
          ))}
        </select>
      </label>
    );
  return (
    <fieldset className="schedule-action">
      <legend>הגדרות ההפעלה</legend>
      <div className="form-columns">
        {!range && (
          <label>
            פעולה
            <select value={action.power ?? 1} onChange={e => set(e.target.value === '0' ? { power: 0 } : { power: 1 })}>
              <option value="1">הפעלה</option>
              <option value="0">כיבוי</option>
            </select>
          </label>
        )}
        {action.power !== 0 && (
          <>
            {choices('mode', 'מצב עבודה', modes)}
            {allowed.includes('temperature') && (
              <label>
                טמפרטורה
                <input
                  type="number"
                  min="16"
                  max="30"
                  placeholder="לפי המזגן"
                  value={action.temperature ?? ''}
                  onChange={e => change('temperature', e.target.value)}
                />
              </label>
            )}
            {choices('fan', 'מהירות מפוח', fans)}
            {choices('vertical', 'תריס אנכי', verticalSwing)}
            {choices('horizontal', 'תריס אופקי', horizontalSwing)}
          </>
        )}
      </div>
      {action.power !== 0 && Object.keys(operatingOptions).some(key => allowed.includes(key)) && (
        <details
          className="schedule-options"
          open={Object.keys(operatingOptions).some(key => action[key] !== undefined)}
        >
          <summary>הגדרות נוספות</summary>
          <div className="form-columns">
            {(Object.keys(operatingOptions) as (keyof typeof operatingOptions)[])
              .filter(key => allowed.includes(key))
              .map(key => (
                <Hint key={key} text={settingHints[key]}>
                  {described => (
                    <label>
                      {operatingOptions[key]}
                      <select
                        {...described}
                        aria-label={operatingOptions[key]}
                        value={action[key] ?? ''}
                        onChange={e => change(key, e.target.value)}
                      >
                        <option value="">לפי המזגן</option>
                        <option value="0">כבוי</option>
                        <option value={key === 'quiet' ? 2 : 1}>פעיל</option>
                      </select>
                    </label>
                  )}
                </Hint>
              ))}
          </div>
        </details>
      )}
    </fieldset>
  );
}

export function ScheduleEditor({
  devices,
  initial,
  preset,
  close,
  save,
}: {
  devices: Device[];
  initial?: Partial<Schedule>;
  preset: string;
  close: () => void;
  save: (rule: Rule) => Promise<void>;
}) {
  const [name, setName] = useState(initial?.name || '');
  const [selected, setSelected] = useState(initial?.devices || (preset ? [preset] : []));
  const [kind, setKind] = useState<keyof typeof kinds>(initial?.kind || 'weekly');
  const [start, setStart] = useState(initial?.time?.slice(0, 5) || '08:00');
  const [end, setEnd] = useState(initial?.end?.slice(0, 5) || '18:00');
  const [at, setAt] = useState(initial?.at ? localMoment(initial.at) : '');
  const [minutes, setMinutes] = useState(45);
  const [pause, setPause] = useState(initial?.paused_until?.slice(0, 16) || '');
  const [week, setWeek] = useState(initial?.days?.length ? initial.days : [6, 0, 1, 2, 3]);
  const [action, setAction] = useState(initial?.action || { power: 1 });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const allowed = settingKeys.filter(
    key => selected.length && devices.filter(d => selected.includes(d.id)).every(d => d.capabilities.includes(key)),
  );
  const sameTargets =
    selected.length === initial?.devices?.length && selected.every(id => initial?.devices?.includes(id) === true);
  const unsupported = Object.keys(action).filter(
    key => key !== 'power' && !allowed.includes(key) && !(sameTargets && initial?.action?.[key] === action[key]),
  );
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (unsupported.length) return;
    setWorking(true);
    setError('');
    try {
      await save({
        name,
        devices: selected,
        action,
        kind: kind === 'countdown' ? 'once' : kind,
        days: kind === 'weekly' || kind === 'range' ? week : [],
        time: kind === 'weekly' || kind === 'range' ? start : null,
        end: kind === 'range' ? end : null,
        at:
          kind === 'countdown'
            ? new Date(serviceNow() + minutes * 60_000).toISOString()
            : kind === 'once'
              ? initial?.at && at === localMoment(initial.at)
                ? initial.at
                : at
              : null,
        enabled: initial?.enabled ?? true,
        paused_until: pause || null,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'השמירה נכשלה');
    } finally {
      setWorking(false);
    }
  }
  return (
    <Modal title={initial?.id ? 'עריכת תזמון' : 'תזמון חדש'} close={close}>
      <form className="editor" onSubmit={submit}>
        <label>
          שם התזמון
          <input
            required
            maxLength={80}
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="למשל, פתיחת המשרד"
          />
        </label>
        <fieldset>
          <legend>מזגנים</legend>
          <div className="choices">
            {devices.map(d => (
              <label key={d.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(d.id)}
                  onChange={e =>
                    setSelected(e.target.checked ? [...selected, d.id] : selected.filter(id => id !== d.id))
                  }
                />
                {d.name}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="form-columns">
          <label>
            סוג תזמון
            <select
              value={kind}
              onChange={e => {
                const value = e.target.value as typeof kind;
                setKind(value);
                if (value === 'range' && action.power === 0) setAction({ power: 1 });
              }}
            >
              {Object.entries(kinds).map(([key, value]) => (
                <option key={key} value={key}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          {(kind === 'weekly' || kind === 'range') && (
            <label>
              {kind === 'range' ? 'שעת הפעלה' : 'שעה'}
              <input type="time" required value={start} onChange={e => setStart(e.target.value)} />
            </label>
          )}
          {kind === 'range' && (
            <label>
              שעת כיבוי
              <input type="time" required value={end} onChange={e => setEnd(e.target.value)} />
            </label>
          )}
          {kind === 'once' && (
            <label>
              מועד בשעון ישראל
              <input type="datetime-local" step="1" required value={at} onChange={e => setAt(e.target.value)} />
            </label>
          )}
          {kind === 'countdown' && (
            <label>
              בעוד כמה דקות
              <WholeNumberInput min="1" max="1440" required value={minutes || ''} change={setMinutes} />
            </label>
          )}
        </div>
        {(kind === 'weekly' || kind === 'range') && (
          <fieldset className="mode-picker">
            <legend>ימי חזרה</legend>
            <WeekdayPicker
              chosen={day => week.includes(day)}
              toggle={day => setWeek(week.includes(day) ? week.filter(d => d !== day) : [...week, day])}
            />
            <button type="button" onClick={() => setWeek(weekOrder)}>
              כל יום
            </button>
          </fieldset>
        )}
        <ActionFields action={action} set={setAction} allowed={allowed} range={kind === 'range'} />
        {selected.length > 0 && !allowed.length && action.power !== 0 && (
          <p className="muted">טרם דווחו הגדרות הפעלה משותפות למזגנים שנבחרו. ניתן לשמור הפעלה במצב הקיים.</p>
        )}
        {unsupported.length > 0 && (
          <div className="notice">
            <div>
              <strong>חלק מההגדרות אינן זמינות לכל המזגנים שנבחרו.</strong>
              <p>בחרו מזגנים תואמים או הסירו את ההגדרות האלה מהתזמון.</p>
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  setAction(Object.fromEntries(Object.entries(action).filter(([key]) => !unsupported.includes(key))))
                }
              >
                הסר הגדרות לא זמינות
              </button>
            </div>
          </div>
        )}
        <label>
          השהיה עד מועד מסוים
          <input type="datetime-local" value={pause} onChange={e => setPause(e.target.value)} />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={!selected.length || working || unsupported.length > 0}>
          {working ? 'שומר…' : 'שמירת תזמון'}
        </button>
      </form>
    </Modal>
  );
}

function localMoment(value: string) {
  return (/[Z+]|T\d\d:\d\d.*-/.test(value) ? wallInput(new Date(value)) : value).slice(0, 19);
}

export function Schedules({
  rows,
  history,
  devices,
  selected,
  select,
  edit,
  mutate,
  readOnly = false,
}: {
  rows: Schedule[];
  history: Receipt[];
  devices: Device[];
  selected: string;
  select: (id: string) => void;
  edit: (item: Partial<Schedule>) => void;
  mutate: (path: string, method: string, body?: unknown) => void;
  readOnly?: boolean;
}) {
  const [view, setView] = useState('list');
  const [filter, setFilter] = useState('all');
  const [remove, setRemove] = useState<Schedule | null>(null);
  const byDevice = rows.filter(s => !selected || s.devices.includes(selected));
  const visible = byDevice.filter(s => filter === 'all' || s.enabled === (filter === 'active'));
  const latestRuns = history.filter(
    (entry, index) =>
      entry.schedule &&
      (selected ? selected === entry.device : true) &&
      !history.slice(0, index).some(newer => newer.schedule === entry.schedule && newer.device === entry.device),
  );
  const failed = latestRuns.filter(r =>
    ['unverified', 'clean_reverted', 'offline', 'missed', 'conflict', 'unknown', 'unsupported'].includes(r.status),
  );
  const names = (ids: string[]) => ids.map(id => devices.find(d => d.id === id)?.name ?? id.slice(-4)).join(' · ');
  const rulesOnly = (item: Schedule): Rule => {
    const { id, next, next_action, skipping, editVersion: _editVersion, ...rule } = item;
    const { source: _source, ...clean } = rule as Rule & { source?: string };
    return clean;
  };
  return (
    <section className="interior">
      <div className="section-heading">
        <div>
          <h1 data-page-entry>מרכז התזמונים</h1>
          <p>
            {byDevice.filter(s => s.enabled && s.next).length} פעילים · {byDevice.filter(s => !s.enabled).length} מושהים
          </p>
        </div>
        {!readOnly && (
          <button className="primary" onClick={() => edit({})} disabled={!devices.length}>
            <Plus size={18} />
            תזמון חדש
          </button>
        )}
      </div>
      {readOnly && <p className="muted">עריכת תזמונים דורשת חשבון עם הרשאת שליטה.</p>}
      <div className="notice">
        <CalendarClock size={21} />
        <div>
          <strong>תזמוני HomeHub</strong>
          <p>
            בבית מחובר לסנכרון, תזמונים מסונכרנים בין המחשבים המאושרים. נדרש מחשב מחובר וזמין בזמן הביצוע. בדקו
            באפליקציית EWPE לפני הוספת תזמון חופף.
          </p>
        </div>
      </div>
      {failed.length > 0 && (
        <a
          className="notice alert-notice"
          href="#schedule-history"
          onClick={e => {
            e.preventDefault();
            document.getElementById('schedule-history')?.scrollIntoView({ block: 'start' });
          }}
        >
          <strong>{failed.length} ביצועי תזמון אחרונים דורשים בדיקה</strong>
          <span>פתיחת היומן</span>
        </a>
      )}
      <div className="toolbar">
        <label className="inline-label">
          מזגן
          <select value={selected} onChange={e => select(e.target.value)}>
            <option value="">כל המזגנים</option>
            {devices.map(d => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <select aria-label="סינון תזמונים" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">כל המצבים</option>
          <option value="active">פעילים</option>
          <option value="paused">מושהים</option>
        </select>
        <div className="segmented">
          <button aria-pressed={view === 'list'} onClick={() => setView('list')}>
            <List size={16} /> רשימה
          </button>
          <button aria-pressed={view === 'week'} onClick={() => setView('week')}>
            <CalendarDays size={16} /> שבוע
          </button>
        </div>
      </div>
      {view === 'week' ? (
        <div className="week-scroll">
          <div className="week">
            {weekOrder.map(day => (
              <div key={day}>
                <strong>{weekdayNames[day]}</strong>
                {visible
                  .filter(s => s.enabled && s.kind !== 'once')
                  .flatMap(s => {
                    const matches: { time: string; label: string }[] = [];
                    if (s.days.includes(day)) matches.push({ time: s.time || '', label: actionLabel(s.action) });
                    if (
                      s.kind === 'range' &&
                      s.days.some(d => (d + Number((s.end || '') < (s.time || ''))) % 7 === day)
                    )
                      matches.push({ time: s.end || '', label: 'כיבוי' });
                    return matches.map(entry => (
                      <button key={s.id + entry.time} disabled={readOnly} onClick={() => edit(s)}>
                        <bdi>{entry.time.slice(0, 5)}</bdi> {entry.label}
                        <small>{names(s.devices)}</small>
                      </button>
                    ));
                  })}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="schedule-rows">
          {visible.length === 0 && <div className="empty-small">אין תזמונים מקומיים בתצוגה הזאת.</div>}
          {visible.map(s => {
            const last = history.find(h => h.schedule === s.id && h.status !== 'sending');
            const paused = !s.enabled || (s.paused_until && s.paused_until > wallInput(new Date()));
            return (
              <article {...scheduleTarget(s.id)} className="schedule-row" key={s.id}>
                <div className="run-time">
                  <bdi>{s.time?.slice(0, 5) || (s.at && localMoment(s.at).slice(11, 16)) || '—'}</bdi>
                  <small>
                    {paused
                      ? 'מושהה'
                      : s.source === 'shared'
                        ? 'מסונכרן'
                        : s.source === 'pending'
                          ? 'ממתין לסנכרון'
                          : s.source === 'conflict'
                            ? 'התנגשות עריכה'
                            : 'מקומי'}
                  </small>
                </div>
                <div className="schedule-copy">
                  <strong>{s.name}</strong>
                  <p>
                    {actionLabel(s.action)}
                    {s.end && ` עד ${s.end.slice(0, 5)}`} · {names(s.devices)}
                  </p>
                  <small>
                    {s.next ? `הבא ${clock(s.next, true)}` : 'אין ביצוע עתידי'}
                    {s.skipping && ' · הביצוע הקרוב ידולג'}
                    {last && ` · אחרון ${clock(last.time, true)} · ${status[last.status] ?? last.status}`}
                  </small>
                </div>
                {!readOnly && (
                  <div className="row-actions">
                    <button className="secondary" onClick={() => edit(s)}>
                      עריכה
                    </button>
                    <button
                      className="icon-button"
                      title={s.enabled ? 'השהיה' : 'הפעלה'}
                      aria-label={s.enabled ? 'השהיה' : 'הפעלה'}
                      onClick={() =>
                        mutate(`/schedules/${s.id}` + versionQuery(s), 'PATCH', {
                          ...rulesOnly(s),
                          enabled: !s.enabled,
                        })
                      }
                    >
                      {s.enabled ? <Pause size={17} /> : <Play size={17} />}
                    </button>
                    <button
                      className="icon-button"
                      aria-label={s.skipping ? 'ביטול דילוג' : 'דילוג חד־פעמי'}
                      title={s.skipping ? 'ביטול דילוג' : 'דילוג חד־פעמי'}
                      disabled={!s.next && !s.skipping}
                      onClick={() => mutate(`/schedules/${s.id}/skip` + versionQuery(s), 'POST')}
                    >
                      <SkipForward size={17} />
                    </button>
                    <button
                      className="icon-button"
                      aria-label="שכפול"
                      title="שכפול"
                      onClick={() => edit({ ...rulesOnly(s), name: s.name + ' – עותק' })}
                    >
                      <Copy size={17} />
                    </button>
                    <button className="icon-button" aria-label="מחיקת תזמון" title="מחיקה" onClick={() => setRemove(s)}>
                      <Trash2 size={17} />
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {!readOnly && rows.length > 0 && (
        <div className="row-actions batch">
          <button className="secondary" onClick={() => mutate('/schedule-batch?enabled=false', 'POST')}>
            השהיית כל התזמונים
          </button>
          <button className="secondary" onClick={() => mutate('/schedule-batch?enabled=true', 'POST')}>
            הפעלת כל התזמונים
          </button>
        </div>
      )}
      <h2 className="history-heading" id="schedule-history">
        יומן ביצוע
      </h2>
      {!history.length && <p className="muted">אין עדיין ביצועי תזמונים ביומן.</p>}
      <div className="history-list">
        {history
          .filter(h => h.schedule && (!selected || h.device === selected))
          .slice(0, 20)
          .map(h => (
            <div key={h.id}>
              <span>
                {h.name} · {names([h.device])}
              </span>
              <small>{clock(h.time, true)}</small>
              <strong data-status={h.status}>{status[h.status] || h.status}</strong>
            </div>
          ))}
      </div>
      {remove && (
        <Modal title="מחיקת תזמון" close={() => setRemove(null)}>
          <p>למחוק את ״{remove.name}״?</p>
          <button
            className="danger"
            onClick={() => {
              mutate(`/schedules/${remove.id}` + versionQuery(remove), 'DELETE');
              setRemove(null);
            }}
          >
            מחיקת תזמון
          </button>
        </Modal>
      )}
    </section>
  );
}

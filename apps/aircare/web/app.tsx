import { HomeShortcutSettings, ShortcutCard, ShortcutSurface } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useCallback, useEffect, useState } from 'react';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import {
  appMount,
  array,
  bool,
  decode,
  deviceClient,
  num,
  object,
  optionalOutcome,
  str,
} from '../../../shared/ui/react/device-client.ts';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import type { CommandOutcome } from '../../../shared/ui/react/device-client.ts';
import { DeviceDialog, freshnessLabel, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { RangeControl, Toggle, Segments, ModeIcon, coverage } from './controls.tsx';
import { XiaomiWizard } from './xiaomi-wizard.tsx';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const availability = {
  waiting: 'ממתין לקריאה',
  online: 'מחובר',
  offline: 'המטהר אינו זמין',
  needsAuthorization: 'נדרש חיבור מחדש',
  identityMismatch: 'נמצא מכשיר אחר בכתובת',
  unverified: 'תוצאת הפקודה לא אומתה',
  pendingVerification: 'ממתין לאימות מקומי',
  stale: 'המדידה אינה עדכנית',
};
const messages: Record<string, string> = {
  invalidInput: 'בדקו את הכתובת, האסימון ושם המטהר.',
  sessionExpired: 'רעננו את הדף ונסו שוב.',
  scheduleNotConfigured: 'טרם התקבל חיבור לסנכרון התזמונים.',
  scheduleConflict: 'התזמון השתנה במחשב אחר. רעננו וערכו שוב.',
  scheduleLimit: 'הגעתם למכסת התזמונים.',
  authorizationUnverified: 'המטהר לא החזיר תשובה מאומתת. בדקו את החיבור ואת האסימון של המטהר הזה.',
  alreadyRegistered: 'המטהר נמצא כבר ב־AirCare. אפשר לעדכן את החיבור מכרטיס המכשיר.',
  notFound: 'המטהר לא נמצא.',
  identityMismatch: 'המכשיר בכתובת הזו אינו המטהר שנבחר.',
  addressInUse: 'הכתובת משויכת למטהר אחר.',
  unsupportedModel: 'הדגם המדווח אינו מופיע ברשימת הדגמים שנבדקים כעת.',
  vaultUnavailable: 'לא ניתן לשמור את ההרשאה המוצפנת ב־Windows.',
  busy: 'פעולה אחרת עדיין מתבצעת.',
  deviceLimit: 'רשימת המטהרים מלאה.',
};
const modeNames = ['אוטומטי', 'שינה', 'מועדף', 'דרגות'];
const selectionKey = 'aircare.lastDevice';
const mount = appMount('aircare');
const api = deviceClient(
  mount + '/api',
  { 'X-AirCare-Client': 'web' },
  {
    error: code => messages[code] ?? 'הפעולה לא הושלמה.',
    timeout: 35000,
    renew: async () => {
      await fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    },
  },
);
type Device = {
  id: string;
  name: string;
  room: string;
  model: string;
  ip: string;
  availability: keyof typeof availability;
  checkedAt: number | null;
  lastMode?: number | null;
  values: Record<string, number | boolean>;
  controls: string[];
};
type Sample = { time: number; pm25: number };
const isDevice = (item: unknown): item is Device =>
  object(item) &&
  [item.id, item.name, item.room, item.model, item.ip].every(str) &&
  typeof item.id === 'string' &&
  /^[a-f0-9]{8}$/.test(item.id) &&
  str(item.availability) &&
  Object.hasOwn(availability, item.availability) &&
  (item.checkedAt === null || num(item.checkedAt)) &&
  (item.lastMode === undefined ||
    item.lastMode === null ||
    (num(item.lastMode) && [0, 1, 2, 3].includes(item.lastMode))) &&
  object(item.values) &&
  Object.values(item.values).every(v => num(v) || bool(v)) &&
  array(item.controls, str);
const overview = (value: unknown) =>
  decode<{ devices: Device[] }>(value, object(value) && array(value.devices, isDevice));
const single = (value: unknown) => decode<Device>(value, isDevice(value));
const outcome = (value: unknown) =>
  decode<{ outcome: CommandOutcome }>(
    value,
    object(value) && value.outcome !== undefined && optionalOutcome(value.outcome),
  );
const reading = (value: unknown): value is Sample =>
  object(value) && num(value.time) && num(value.pm25) && value.pm25 >= 0;
const history = (value: unknown) =>
  decode<{ samples: Sample[] }>(value, object(value) && array(value.samples, reading));
const none = () => undefined;
const time = new Intl.DateTimeFormat('he-IL', { hour: '2-digit', minute: '2-digit' });

function savedSelection() {
  try {
    return localStorage.getItem(selectionKey);
  } catch {
    return null;
  }
}

type NoticeTone = 'success' | 'info' | 'warning';
type Feedback = { message: string; tone: NoticeTone };
const pendingMessage = 'מבצע פעולה וממתין לאימות מהמטהר…';

function Graph({ samples }: { samples: Sample[] }) {
  if (samples.length < 2) return <p className="empty-chart">הגרף יתעדכן לאחר שיצטברו מדידות.</p>;
  const first = samples[0]!;
  const last = samples.at(-1)!;
  const span = Math.max(1, last.time - first.time);
  const peak = Math.max(40, ...samples.map(point => point.pm25));
  const paths: string[][] = [[]];
  let previous = first.time;
  for (const point of samples) {
    if (point.time - previous > 150) paths.push([]);
    paths.at(-1)!.push(`${10 + (300 * (point.time - first.time)) / span},${90 - (77 * point.pm25) / peak}`);
    previous = point.time;
  }
  return (
    <>
      <svg className="chart" viewBox="0 0 320 100" role="img" aria-label="היסטוריית ריכוז חלקיקי PM2.5">
        <path className="chart-grid" d="M10 20h300M10 45h300M10 70h300M10 90h300" />
        {paths.map((points, i) =>
          points.length > 1 ? (
            <polyline key={i} points={points.join(' ')} />
          ) : (
            <circle key={i} cx={points[0]?.split(',')[0]} cy={points[0]?.split(',')[1]} r="2" />
          ),
        )}
      </svg>
      <div className="chart-times" dir="ltr">
        <span>{time.format(first.time * 1000)}</span>
        <span>{time.format(last.time * 1000)}</span>
      </div>
    </>
  );
}

function History({ id }: { id: string }) {
  const read = useCallback(
    (signal: AbortSignal) => api('/devices/' + id + '/history', history, 'GET', undefined, signal),
    [id],
  );
  const graph = usePolling(read, 30000, 4500, id);
  return (
    <section className="panel history">
      <div className="section-head">
        <h2>איכות האוויר היום</h2>
        <span className="muted">
          {graph.freshness === 'stale'
            ? 'מידע ישן'
            : graph.freshness === 'refreshing'
              ? freshnessLabel(graph)
              : '24 שעות אחרונות'}
        </span>
      </div>
      {graph.value ? <Graph samples={graph.value.samples} /> : <p className="empty-chart">{freshnessLabel(graph)}</p>}
    </section>
  );
}

type ScheduleSettings = {
  mode: number;
  field?: 'favoriteLevel' | 'favoriteSpeed' | 'fanLevel' | 'manualLevel';
  value?: number;
};
type ScheduleValue = {
  device: string;
  model: string;
  name: string;
  minute: number;
  days: number;
  power: boolean;
  enabled: boolean;
  settings?: ScheduleSettings;
};
type ScheduleRow = {
  id: string;
  value: ScheduleValue | null;
  revision: number;
  editId: string | null;
  pending: boolean;
  conflict: boolean;
  rejectedValue?: ScheduleValue | null;
  last?: { at: number; outcome: string } | null;
};
type ScheduleState = { configured: boolean; fresh: boolean; scheduleProtocol?: number; schedules: ScheduleRow[] };
const scheduleSettings = (v: unknown): v is ScheduleSettings =>
  object(v) &&
  num(v.mode) &&
  Number.isInteger(v.mode) &&
  v.mode >= 0 &&
  v.mode <= 3 &&
  ((v.field === undefined && v.value === undefined) ||
    (num(v.value) &&
      Number.isInteger(v.value) &&
      ((v.mode === 2 &&
        ((v.field === 'favoriteLevel' && v.value >= 0 && v.value <= 11) ||
          (v.field === 'favoriteSpeed' && v.value >= 200 && v.value <= 2300))) ||
        (v.mode === 3 && (v.field === 'fanLevel' || v.field === 'manualLevel') && v.value >= 1 && v.value <= 3))));
const scheduleValue = (v: unknown): v is ScheduleValue =>
  object(v) &&
  str(v.device) &&
  str(v.model) &&
  str(v.name) &&
  num(v.minute) &&
  Number.isInteger(v.minute) &&
  v.minute >= 0 &&
  v.minute < 1440 &&
  num(v.days) &&
  Number.isInteger(v.days) &&
  v.days >= 1 &&
  v.days <= 127 &&
  bool(v.power) &&
  bool(v.enabled) &&
  (v.settings === undefined || (v.power && scheduleSettings(v.settings)));
const scheduleRow = (v: unknown): v is ScheduleRow =>
  object(v) &&
  str(v.id) &&
  (v.value === null || scheduleValue(v.value)) &&
  num(v.revision) &&
  (v.editId === null || str(v.editId)) &&
  bool(v.pending) &&
  bool(v.conflict) &&
  (v.rejectedValue == null || scheduleValue(v.rejectedValue)) &&
  (v.last == null || (object(v.last) && num(v.last.at) && str(v.last.outcome)));
const scheduleState = (v: unknown) =>
  decode<ScheduleState>(
    v,
    object(v) &&
      bool(v.configured) &&
      bool(v.fresh) &&
      (v.scheduleProtocol === undefined || num(v.scheduleProtocol)) &&
      array(v.schedules, scheduleRow),
  );
const weekdays = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
const scheduleTime = (minute: number) =>
  String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');

function scheduleSummary(value: ScheduleValue) {
  if (!value.power) return 'כיבוי';
  if (!value.settings) return 'הפעלה במצב הקיים';
  const { mode, field, value: strength } = value.settings;
  return (
    'הפעלה · ' +
    modeNames[mode] +
    (strength === undefined
      ? ''
      : field === 'favoriteSpeed'
        ? ` · ${strength} RPM`
        : field === 'favoriteLevel'
          ? ` · ${coverage(strength)}`
          : ` · דרגה ${strength}`)
  );
}

function Schedules({ device, control }: { device: Device; control: boolean }) {
  const [epoch, setEpoch] = useState(0);
  const [draft, setDraft] = useState<{ row?: ScheduleRow; value: ScheduleValue }>();
  const operation = useOperation();
  const load = useCallback(
    (signal: AbortSignal) => api('/schedules', scheduleState, 'GET', undefined, signal),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [epoch],
  );
  const status = usePolling(load, 3500);
  const state = status.value;
  const extended = state?.scheduleProtocol === 2;
  const rows = state?.schedules.filter(item => (item.value ?? item.rejectedValue)?.device === device.id) ?? [];
  const change = (row: ScheduleRow | undefined, value: ScheduleValue | null) =>
    operation.perform(async () => {
      const result = await api('/schedules', scheduleState, 'POST', {
        id: row?.id ?? crypto.randomUUID(),
        value,
        revision: row?.revision ?? 0,
        editId: row?.editId ?? null,
      });
      setDraft(undefined);
      setEpoch(v => v + 1);
      return result;
    });
  return (
    <section className="panel aircare-schedules">
      <div className="section-head">
        <h2>תזמונים</h2>
        <span className="muted">{state?.fresh ? 'מסונכרן' : state?.configured ? 'ממתין לסנכרון' : 'ממתין לחיבור'}</span>
      </div>
      <p className="muted">הפעלה, מצב ועוצמה לפי שעון ישראל. מחשב מצומד עם גישה למטהר מבצע את התזמון פעם אחת.</p>
      {state?.configured && !extended && <p className="mode-note">עדכנו את Platform כדי לתזמן גם מצב פעולה ועוצמה.</p>}
      {!state?.configured && <p className="mode-note">תזמונים זמינים לאחר חיבור המחשב לסנכרון הבית.</p>}
      {state?.schedules.some(item => item.conflict) && (
        <p role="alert">שינוי בתזמון נתקל בהתנגשות עם תזמון אחר או עריכה ממחשב אחר. הערך המשותף מופיע ברשימה.</p>
      )}
      {state?.schedules.some(item => item.pending && item.value === null) && (
        <p role="status">הסרת תזמון ממתינה לאישור בענן.</p>
      )}
      {rows.length === 0 && state?.configured && <p className="muted">אין תזמונים שמורים למטהר זה.</p>}
      {rows.map(
        row =>
          row.value && (
            <div className="schedule-row" key={row.id}>
              <div>
                <strong dir="auto">{row.value.name}</strong>
                <p className="muted">
                  <bdi>{scheduleTime(row.value.minute)}</bdi> · {scheduleSummary(row.value)} ·{' '}
                  {weekdays.filter((_, i) => row.value!.days & (1 << i)).join(' ')}
                  {row.value.enabled ? '' : ' · מושבת'}
                  {row.pending ? ' · ממתין לאישור' : ''}
                </p>
                {row.last && (
                  <small>
                    {new Date(row.last.at).toLocaleString('he-IL')} ·{' '}
                    {row.last.outcome === 'verified'
                      ? 'בוצע ואומת'
                      : row.last.outcome === 'rejected'
                        ? 'לא בוצע'
                        : row.last.outcome === 'partial'
                          ? 'בוצע חלקית'
                          : 'תוצאה לא אומתה'}
                  </small>
                )}
              </div>
              {control && (
                <div className="schedule-buttons">
                  <button disabled={operation.busy} onClick={() => setDraft({ row, value: { ...row.value! } })}>
                    עריכה
                  </button>
                  <button
                    disabled={operation.busy}
                    onClick={() => {
                      if (window.confirm('להסיר את התזמון?')) void change(row, null);
                    }}
                  >
                    הסרה
                  </button>
                </div>
              )}
            </div>
          ),
      )}
      {rows
        .filter(row => !row.value && row.conflict && row.rejectedValue)
        .map(row => (
          <div className="schedule-row" key={row.id}>
            <span>{row.rejectedValue!.name} · השינוי נדחה</span>
            {control && (
              <button disabled={operation.busy} onClick={() => setDraft({ row, value: { ...row.rejectedValue! } })}>
                ערוך מחדש
              </button>
            )}
          </div>
        ))}
      {control && state?.configured && !draft && (
        <button
          className="primary"
          onClick={() =>
            setDraft({
              value: {
                device: device.id,
                model: device.model,
                name: 'הפעלת מטהר',
                minute: 480,
                days: 127,
                power: true,
                enabled: true,
              },
            })
          }
        >
          הוסף תזמון
        </button>
      )}
      {draft && (
        <form
          onSubmit={event => {
            event.preventDefault();
            void change(draft.row, draft.value);
          }}
        >
          <label>
            שם
            <input
              value={draft.value.name}
              required
              maxLength={64}
              onChange={e => setDraft({ ...draft, value: { ...draft.value, name: e.target.value } })}
            />
          </label>
          <label>
            שעה
            <input
              type="time"
              dir="ltr"
              required
              value={scheduleTime(draft.value.minute)}
              onChange={e => {
                const [h, m] = e.target.value.split(':').map(Number);
                if (Number.isFinite(h) && Number.isFinite(m))
                  setDraft({ ...draft, value: { ...draft.value, minute: h! * 60 + m! } });
              }}
            />
          </label>
          <div className="schedule-days" role="group" aria-label="ימי השבוע">
            {weekdays.map((day, i) => (
              <button
                type="button"
                key={day}
                aria-pressed={Boolean(draft.value.days & (1 << i))}
                onClick={() => setDraft({ ...draft, value: { ...draft.value, days: draft.value.days ^ (1 << i) } })}
              >
                {day}
              </button>
            ))}
          </div>
          <label>
            פעולה
            <select
              value={draft.value.power ? 'on' : 'off'}
              onChange={e =>
                setDraft({
                  ...draft,
                  value: {
                    ...draft.value,
                    power: e.target.value === 'on',
                    settings: e.target.value === 'on' ? draft.value.settings : undefined,
                  },
                })
              }
            >
              <option value="on">הפעלה</option>
              <option value="off">כיבוי</option>
            </select>
          </label>
          {draft.value.power && extended && (
            <>
              <label>
                מצב פעולה
                <select
                  aria-label="מצב פעולה"
                  value={draft.value.settings?.mode ?? ''}
                  onChange={e =>
                    setDraft({
                      ...draft,
                      value: {
                        ...draft.value,
                        settings: e.target.value === '' ? undefined : { mode: Number(e.target.value) },
                      },
                    })
                  }
                >
                  <option value="">המצב הקיים במטהר</option>
                  {modeNames.map((name, index) => (
                    <option key={name} value={index}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {draft.value.settings?.mode === 2 && (
                <label>
                  סוג עוצמה
                  <select
                    aria-label="סוג עוצמה"
                    value={draft.value.settings.field ?? ''}
                    onChange={e => {
                      const field = e.target.value as ScheduleSettings['field'];
                      setDraft({
                        ...draft,
                        value: {
                          ...draft.value,
                          settings: field
                            ? { mode: 2, field, value: field === 'favoriteSpeed' ? 800 : 4 }
                            : { mode: 2 },
                        },
                      });
                    }}
                  >
                    <option value="">העוצמה הקיימת</option>
                    <option value="favoriteLevel">דרגה מועדפת</option>
                    <option value="favoriteSpeed">מהירות מנוע (RPM)</option>
                  </select>
                </label>
              )}
              {draft.value.settings?.mode === 3 && (
                <label>
                  עוצמה
                  <select
                    aria-label="עוצמה"
                    value={draft.value.settings.value ?? ''}
                    onChange={e => {
                      const field =
                        draft.value.settings?.field === 'manualLevel'
                          ? 'manualLevel'
                          : draft.value.settings?.field === 'fanLevel'
                            ? 'fanLevel'
                            : num(device.values.fanLevel)
                              ? 'fanLevel'
                              : num(device.values.manualLevel)
                                ? 'manualLevel'
                                : undefined;
                      setDraft({
                        ...draft,
                        value: {
                          ...draft.value,
                          settings:
                            e.target.value !== '' && field
                              ? { mode: 3, field, value: Number(e.target.value) }
                              : { mode: 3 },
                        },
                      });
                    }}
                  >
                    <option value="">הדרגה הקיימת</option>
                    {(num(device.values.fanLevel) || num(device.values.manualLevel) || draft.value.settings.field) &&
                      [1, 2, 3].map(n => (
                        <option key={n} value={n}>
                          דרגה {n}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {draft.value.settings?.mode === 2 && draft.value.settings.field && (
                <RangeControl
                  title={draft.value.settings.field === 'favoriteSpeed' ? 'מהירות מועדפת' : 'עוצמה מועדפת'}
                  value={draft.value.settings.value}
                  min={draft.value.settings.field === 'favoriteSpeed' ? 200 : 0}
                  max={draft.value.settings.field === 'favoriteSpeed' ? 2300 : 11}
                  format={draft.value.settings.field === 'favoriteSpeed' ? n => `${n} RPM` : coverage}
                  disabled={operation.busy}
                  commit={value =>
                    setDraft({ ...draft, value: { ...draft.value, settings: { ...draft.value.settings!, value } } })
                  }
                />
              )}
            </>
          )}
          <label className="schedule-enabled">
            <input
              type="checkbox"
              checked={draft.value.enabled}
              onChange={e => setDraft({ ...draft, value: { ...draft.value, enabled: e.target.checked } })}
            />
            פעיל
          </label>
          <div className="schedule-buttons">
            <button className="primary" disabled={operation.busy || !draft.value.days || !draft.value.name.trim()}>
              שמור תזמון
            </button>
            <button type="button" disabled={operation.busy} onClick={() => setDraft(undefined)}>
              ביטול
            </button>
          </div>
        </form>
      )}
      {operation.notice && <p role="alert">{operation.notice}</p>}
    </section>
  );
}

function Enrollment({ existing, close, saved }: { existing?: Device; close: () => void; saved: (id: string) => void }) {
  const operation = useOperation();
  return (
    <DeviceDialog
      title={existing ? 'עדכון חיבור המטהר' : 'הוספת מטהר אוויר'}
      close={() => {
        if (!operation.busy) close();
      }}
    >
      <p className="muted">השתמשו בכתובת שהנתב מציג ובאסימון של המטהר מחשבון Xiaomi Home.</p>
      <form
        onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const fields = new FormData(form);
          const body = Object.fromEntries(fields);
          const secret = form.elements.namedItem('token');
          if (secret instanceof HTMLInputElement) secret.value = '';
          void operation.perform(async () => {
            const device = await api(
              '/devices' + (existing ? '/' + existing.id : ''),
              single,
              existing ? 'PATCH' : 'POST',
              body,
            );
            saved(device.id);
          });
        }}
      >
        <label>
          שם המטהר
          <input name="name" required maxLength={64} defaultValue={existing?.name} autoFocus />
        </label>
        <label>
          חדר
          <input name="room" maxLength={64} defaultValue={existing?.room} />
        </label>
        <label>
          כתובת IPv4
          <input
            name="ip"
            required
            dir="ltr"
            inputMode="decimal"
            maxLength={15}
            defaultValue={existing?.ip}
            placeholder="192.168.1.25"
          />
        </label>
        <label>
          אסימון miIO
          <input
            name="token"
            type="password"
            required
            autoComplete="off"
            dir="ltr"
            minLength={32}
            maxLength={32}
            pattern="[A-Fa-f0-9]{32}"
          />
        </label>
        {operation.notice && <p role="alert">{operation.notice}</p>}
        <button className="primary" disabled={operation.busy}>
          {operation.busy ? 'בודק את החיבור…' : 'אימות ושמירה'}
        </button>
      </form>
    </DeviceDialog>
  );
}

export function App() {
  const mountedRole = usePageRole();
  const mountedControl = !mount || mountedRole === 'control';
  const shortcut = shortcutMode();
  const { theme, setTheme } = useTheme();
  const [epoch, setEpoch] = useState(0);
  const reload = () => setEpoch(value => value + 1);
  const [selection, setSelection] = useState(() => shortcut ?? savedSelection());
  const select = useCallback((id: string | null) => {
    setSelection(id);
    try {
      if (id === null) localStorage.removeItem(selectionKey);
      else localStorage.setItem(selectionKey, id);
    } catch {
      /* Selection still applies in this page. */
    }
  }, []);
  const [showXiaomi, setShowXiaomi] = useState(false);
  const [enroll, setEnroll] = useState<Device | 'new'>();
  const [settings, setSettings] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const operation = useOperation();
  const [feedback, setFeedback] = useState<{ tone: NoticeTone; source?: string }>({ tone: 'warning' });
  const { setNotice: setOperationNotice } = operation;
  const dismissNotice = useCallback(() => setOperationNotice(''), [setOperationNotice]);
  // Keep the originating device attached to the message even if the user switches cards.
  function perform<T>(source: string | undefined, task: () => Promise<T>, describe: (value: T) => Feedback) {
    if (operation.busy) return;
    setFeedback({ tone: 'warning', source }); // Exceptions from useOperation are warnings by default.
    return operation.perform(task, value => {
      const result = describe(value);
      setFeedback({ tone: result.tone, source });
      return result.message;
    });
  }
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const changed = () => {
      setVisible(!document.hidden);
      if (!document.hidden) reload();
    };
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const path = '/devices' + (visible ? '?viewing=' + encodeURIComponent(selection ?? 'first') : '');
      const { devices } = await api(path, overview, 'GET', undefined, signal);
      return { devices, selection };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [epoch, selection, visible],
  );
  const stream = usePolling(load, 2500);
  const devices = stream.value?.devices ?? [];
  const device = shortcut
    ? devices.find(item => item.id === shortcut)
    : (devices.find(item => item.id === selection) ?? devices[0]);
  const id = device?.id;
  useEffect(() => {
    // Only a successful response for the current selection can replace it.
    if (
      !shortcut &&
      stream.freshness === 'current' &&
      stream.value.selection === selection &&
      (id ?? null) !== selection
    ) {
      select(id ?? null);
    }
  }, [id, select, selection, shortcut, stream]);
  useEffect(() => {
    setSettings(false);
    setConfirm(false);
  }, [id]);
  const controllable = (field: string) =>
    mountedControl &&
    stream.freshness === 'current' &&
    device?.availability === 'online' &&
    device.controls.includes(field);
  const values = device?.values ?? {};
  const pm25 = values.pm25;
  const filter = values.filterRemaining;
  const online = stream.freshness === 'current' && device?.availability === 'online';
  const connectionHint = !device
    ? ''
    : stream.freshness === 'refreshing'
      ? 'מתבצעת קריאה עדכנית; השליטה תהיה זמינה לאחר אימות מצב המטהר.'
      : stream.freshness !== 'current'
        ? 'לא התקבלה תשובה עדכנית משירות AirCare. נסו לרענן את המצב; אם הבעיה נמשכת בדקו את השער ואת השירות המקומי.'
        : {
            offline:
              'שירות AirCare לא קיבל תשובה מאומתת מהמטהר ברשת הביתית. בדקו שהוא פועל, את כתובת ה־IP ואת החיבור בממשק המקומי.',
            needsAuthorization:
              'שירות AirCare לא הצליח לקרוא את הרשאת המטהר. יש לבדוק את החיבור השמור בממשק המקומי של Windows.',
            identityMismatch: 'המכשיר בכתובת השמורה אינו המטהר הרשום. יש לעדכן את החיבור בממשק המקומי.',
            waiting: 'שירות AirCare ממתין לקריאה ראשונה מהמטהר.',
            pendingVerification: 'החיבור למטהר ממתין לאימות בממשק המקומי.',
            stale: 'שירות AirCare דיווח שהמדידה האחרונה אינה עדכנית. נסו לרענן את המצב.',
            unverified: 'הפעולה האחרונה לא אומתה על ידי המטהר. רעננו את מצב המטהר לפני פקודה נוספת.',
            online: '',
          }[device.availability];
  // Xiaomi Smart Air Purifier 4 separates yellow and orange within the
  // middle range. Use one amber phase for both on HomeHub's three-step display.
  const hasReading = num(pm25) && pm25 >= 0;
  const airQuality = !hasReading
    ? 'unknown'
    : !online
      ? 'stale'
      : pm25 <= 20
        ? 'good'
        : pm25 <= 55
          ? 'moderate'
          : 'poor';
  const qualityLabel = {
    unknown: 'ממתין למדידה',
    stale: 'מדידה אחרונה',
    good: 'איכות אוויר טובה',
    moderate: 'איכות אוויר בינונית',
    poor: 'איכות אוויר ירודה',
  }[airQuality];
  const result = (reply: { outcome: CommandOutcome }): Feedback => ({
    tone:
      reply.outcome.state === 'verified'
        ? 'success'
        : ['uncertain', 'rejected', 'partial'].includes(reply.outcome.state)
          ? 'warning'
          : 'info',
    message: {
      verified: 'מצב המטהר אומת.',
      uncertain: 'התוצאה לא אומתה. קראו שוב את מצב המטהר.',
      rejected:
        reply.outcome.code === 'busy'
          ? 'המטהר עסוק בקריאה. נסו שוב בעוד רגע.'
          : 'הפקודה לא נשלחה. בדקו את הזמינות ואת היכולת.',
      sent: 'הפקודה נשלחה.',
      acknowledged: 'הפקודה אושרה וממתינה לאימות.',
      accepted: 'הפקודה התקבלה.',
      partial: 'הפעולה אומתה חלקית.',
    }[reply.outcome.state],
  });
  function command(field: string, value: number | boolean) {
    if (!id || !controllable(field)) return;
    void perform(
      device?.name,
      async () => {
        const reply = await api('/devices/' + id + '/command', outcome, 'POST', { field, value });
        reload();
        return reply;
      },
      result,
    );
  }
  const measure = (key: string, unit: string, digits?: number) => {
    const value = values[key];
    return num(value) ? `${digits === undefined ? value : value.toFixed(digits)}${unit}` : '—';
  };
  const disabled = (field: string) => operation.busy || !controllable(field);
  const mode = num(values.mode) ? values.mode : device?.lastMode;
  const modeConfirmed = online && num(values.mode);
  // Use the standard MIoT level when reported; the vendor property is a fallback, never a second control.
  const levelField = num(values.fanLevel) ? 'fanLevel' : 'manualLevel';
  const level = values[levelField];
  const selectors = [
    { key: 'brightness', title: 'בהירות תצוגה', options: [0, 1, 2], names: ['כבויה', 'עמומה', 'מלאה'] },
    { key: 'temperatureUnit', title: 'יחידות תצוגה', options: [1, 2], names: ['צלזיוס', 'פרנהייט'] },
  ];
  const airGauge = (
    <div className="gauge">
      <svg viewBox="0 0 260 168" aria-hidden="true">
        <path
          className="gauge-segment"
          d="M32 146a104 104 0 1 1 196 0"
          pathLength="100"
          strokeDasharray="29 71"
          data-band="good"
        />
        <path
          className="gauge-segment"
          d="M32 146a104 104 0 1 1 196 0"
          pathLength="100"
          strokeDasharray="29 71"
          strokeDashoffset="-35.5"
          data-band="moderate"
        />
        <path
          className="gauge-segment"
          d="M32 146a104 104 0 1 1 196 0"
          pathLength="100"
          strokeDasharray="29 71"
          strokeDashoffset="-71"
          data-band="poor"
        />
      </svg>
      <div className="gauge-value">
        <strong dir="ltr">{hasReading ? pm25 : '—'}</strong>
        <span dir="ltr">PM2.5 · µg/m³</span>
      </div>
      <div className="air-quality-label">
        <span aria-hidden="true" />
        {qualityLabel}
      </div>
    </div>
  );
  const powerControl = bool(values.power) && (
    <button
      className="power-button"
      type="button"
      aria-label={values.power ? 'כיבוי' : 'הפעלה'}
      aria-pressed={values.power}
      disabled={disabled('power')}
      onClick={() => command('power', !values.power)}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M12 3v9M6 6a8 8 0 1 0 12 0" />
      </svg>
    </button>
  );
  const modeControls = num(mode) && (
    <div className="modes" role="group" aria-label="מצב פעולה">
      {modeNames.map((name, index) => (
        <button
          key={name}
          type="button"
          aria-pressed={mode === index}
          disabled={disabled('mode')}
          onClick={() => command('mode', index)}
        >
          <span className="mode-icon">
            <ModeIcon mode={index} />
          </span>
          {name}
        </button>
      ))}
    </div>
  );
  if (shortcut) {
    if (!device) return <ShortcutCard name="מטהר אוויר" state={stream.value ? 'המכשיר אינו זמין' : 'טוען…'} />;
    return (
      <ShortcutSurface>
        <section className="panel air aircare-shortcut" data-air-quality={airQuality} aria-label={device.name}>
          <div className="section-head">
            <div>
              <h2 dir="auto">{device.name}</h2>
              <span className="muted">
                {online
                  ? values.power === true
                    ? 'פועל'
                    : values.power === false
                      ? 'כבוי'
                      : 'מחובר'
                  : stream.freshness === 'refreshing'
                    ? freshnessLabel(stream)
                    : 'לא זמין / מידע ישן'}
              </span>
            </div>
            {powerControl}
          </div>
          {airGauge}
          <div className="metrics">
            <div>
              <b dir="ltr">{measure('temperature', '°C', 1)}</b>
              <span>טמפרטורה</span>
            </div>
            <div>
              <b dir="ltr">{measure('humidity', '%')}</b>
              <span>לחות</span>
            </div>
            <div>
              <b dir="ltr">{num(filter) ? `${filter}%` : '—'}</b>
              <span>מסנן</span>
            </div>
          </div>
          {modeControls}
          {(operation.busy || operation.notice) && (
            <p className="shortcut-card-notice" role="status">
              {operation.busy ? 'מבצע…' : operation.notice}
            </p>
          )}
        </section>
      </ShortcutSurface>
    );
  }
  return (
    <>
      <AppHeader
        title="מטהר אוויר"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        actions={
          !mount && (
            <button
              type="button"
              className="primary add-purifier"
              disabled={operation.busy}
              onClick={() => setShowXiaomi(true)}
            >
              ＋ הוספת מטהר
            </button>
          )
        }
      >
        <div
          className="purifier-picker"
          role={devices.length > 1 ? 'group' : undefined}
          aria-label={devices.length > 1 ? 'בחירת מטהר' : undefined}
        >
          {devices.length > 1 &&
            devices.map(item => (
              <button key={item.id} type="button" aria-pressed={item.id === id} onClick={() => select(item.id)}>
                <bdi>{item.name}</bdi>
                {item.room && (
                  <small>
                    <bdi>{item.room}</bdi>
                  </small>
                )}
              </button>
            ))}
        </div>
      </AppHeader>
      <main>
        {!device && (
          <section className="panel empty">
            <h2>
              {stream.freshness === 'loading'
                ? 'טוען את רשימת המטהרים…'
                : stream.freshness === 'current'
                  ? 'אין מטהרים ברשימה'
                  : 'לא ניתן לקרוא את רשימת המטהרים'}
            </h2>
            {stream.freshness === 'current' && (
              <>
                <p>
                  {mount
                    ? 'יש לחבר מטהר מתוך HomeHub המקומי ב־Windows.'
                    : 'יש לחבר מטהר שכבר מופיע באפליקציית Xiaomi Home.'}
                </p>
                {!mount && <button onClick={() => setShowXiaomi(true)}>חיבור מטהר</button>}
              </>
            )}
          </section>
        )}
        {device && (
          <>
            <div className="dashboard">
              <div className="readings-column">
                <section className="panel air" data-air-quality={airQuality}>
                  <div className="section-head">
                    <div>
                      <h2>{device.name}</h2>
                      <span className="muted">{device.room || 'Xiaomi Smart Air Purifier 4'}</span>
                    </div>
                    <span className={'badge' + (online ? ' online' : '')}>
                      {stream.freshness === 'current' ? availability[device.availability] : freshnessLabel(stream)}
                    </span>
                  </div>
                  {airGauge}
                  {connectionHint && (
                    <p className="mode-note" role="status">
                      {connectionHint}
                    </p>
                  )}
                  {mount && !mountedControl && (
                    <p className="mode-note" role="status">
                      {mountedRole === 'view'
                        ? 'החשבון מחובר בהרשאת צפייה בלבד; השליטה ורענון יזום אינם זמינים.'
                        : 'לא התקבלה הרשאת שליטה מהשער. בדקו שהפלטפורמה ו־AirCare מעודכנים וחזרו לדף הבית.'}
                    </p>
                  )}
                  <p className="freshness">
                    {device.checkedAt !== null
                      ? `${online ? 'נמדד' : 'מדידה אחרונה'} ב־${new Date(device.checkedAt * 1000).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
                      : 'אין עדיין מדידה'}{' '}
                    · {online ? 'עדכון אוטומטי' : 'הנתונים אינם חיים'}
                  </p>
                  <div className="metrics">
                    <div>
                      <b dir="ltr">{measure('temperature', '°C', 1)}</b>
                      <span>טמפרטורה</span>
                    </div>
                    <div>
                      <b dir="ltr">{measure('humidity', '%')}</b>
                      <span>לחות</span>
                    </div>
                    <div>
                      <b dir="ltr">{measure('motorRpm', '')}</b>
                      <span>סל״ד</span>
                    </div>
                  </div>
                </section>
                <section className="panel filter-panel">
                  <div className="section-head">
                    <div>
                      <h2>מצב המסנן</h2>
                      <p className="muted">
                        {num(values.filterDays) ? `${values.filterDays} ימים מדווחים` : 'זמן נותר לפי המטהר'}
                      </p>
                    </div>
                    <span className="filter" dir="ltr">
                      {num(filter) ? `${filter}%` : '—'}
                    </span>
                  </div>
                  {num(filter) && (
                    <progress className="filter-progress" aria-label="חיי המסנן" value={filter} max={100} />
                  )}
                </section>
                <History id={device.id} key={device.id} />
              </div>
              <div className="controls">
                <section className="panel control-panel" key={id}>
                  <div className="section-head">
                    <div>
                      <h2>שליטה במטהר</h2>
                      <p className="muted">
                        {values.power === true
                          ? 'המטהר פועל'
                          : values.power === false
                            ? 'המטהר כבוי'
                            : 'מצב הפעלה לא ידוע'}
                      </p>
                    </div>
                    {powerControl}
                  </div>
                  {modeControls}
                  {num(mode) && !modeConfirmed && (
                    <p className="mode-note" role="status">
                      מצב אחרון ידוע · ממתין לקריאה עדכנית
                    </p>
                  )}
                  {mode === 2 && (
                    <div className="direct-controls favorite-controls">
                      <RangeControl
                        title="עוצמה מועדפת"
                        value={num(values.favoriteLevel) ? values.favoriteLevel : undefined}
                        min={0}
                        max={11}
                        format={coverage}
                        unknown="לא נבחרה דרגה מדווחת"
                        disabled={disabled('favoriteLevel')}
                        commit={value => command('favoriteLevel', value)}
                      />
                      <p className="mode-note">
                        שטח חדר משוער לפי דרגות Xiaomi Home. אפשר לבחור דרגה מחדש גם אחרי כיוון סל״ד.
                      </p>
                      <RangeControl
                        title="מהירות מועדפת"
                        value={num(values.favoriteSpeed) ? values.favoriteSpeed : undefined}
                        min={200}
                        max={2300}
                        unit=" RPM"
                        disabled={disabled('favoriteSpeed')}
                        commit={value => command('favoriteSpeed', value)}
                      />
                      <p className="mode-note">כיוון סל״ד ישיר · אינו מבטיח התאמה לדרגת שטח מסוימת.</p>
                    </div>
                  )}
                  {mode === 3 && (
                    <div className="direct-controls level-controls">
                      <Segments
                        title="דרגת מאוורר"
                        value={num(level) ? level : undefined}
                        options={[1, 2, 3]}
                        names={['נמוכה', 'בינונית', 'גבוהה']}
                        disabled={disabled(levelField)}
                        change={value => command(levelField, value)}
                      />
                      {!num(level) && <p className="mode-note">ממתין לקריאת דרגת המאוורר.</p>}
                    </div>
                  )}
                </section>
                {['sound', 'childLock', 'anion', 'brightness', 'temperatureUnit'].some(key => key in values) && (
                  <section className="panel quick-settings" key={'quick-' + id}>
                    <h2>הגדרות מהירות</h2>
                    {[
                      { key: 'sound', name: 'צלילים' },
                      { key: 'childLock', name: 'נעילת ילדים' },
                      { key: 'anion', name: 'יונים שליליים' },
                    ]
                      .filter(item => bool(values[item.key]))
                      .map(item => (
                        <Toggle
                          key={item.key}
                          title={item.name}
                          checked={Boolean(values[item.key])}
                          disabled={disabled(item.key)}
                          change={() => command(item.key, !values[item.key])}
                        />
                      ))}
                    {selectors
                      .filter(item => num(values[item.key]))
                      .map(item => (
                        <Segments
                          key={item.key}
                          title={item.title}
                          value={Number(values[item.key])}
                          options={item.options}
                          names={item.names}
                          disabled={disabled(item.key)}
                          change={value => command(item.key, value)}
                        />
                      ))}
                  </section>
                )}
                <Schedules key={'schedules-' + device.id} device={device} control={mountedControl} />
                <section className="panel actions">
                  <button
                    disabled={!mountedControl || operation.busy}
                    onClick={() =>
                      void perform(
                        device.name,
                        async () => {
                          const item = await api('/devices/' + id + '/refresh', single, 'POST');
                          reload();
                          return item;
                        },
                        item => ({
                          message: availability[item.availability],
                          tone: item.availability === 'online' ? 'success' : 'warning',
                        }),
                      )
                    }
                  >
                    רענון מצב
                  </button>
                  <button disabled={operation.busy} onClick={() => setSettings(true)}>
                    {mount ? 'קיצורים ופרטי המטהר' : 'ניהול חיבור המטהר'}
                  </button>
                </section>
              </div>
            </div>
          </>
        )}
        {settings && device && (
          <DeviceDialog title={mount ? 'קיצורים ופרטי המטהר' : 'ניהול חיבור המטהר'} close={() => setSettings(false)}>
            <HomeShortcutSettings devices={devices} />
            <p dir="ltr" className="model">
              {device.model} · {device.ip}
            </p>
            {!mount && (
              <div className="actions">
                <button
                  onClick={() => {
                    setSettings(false);
                    setShowXiaomi(true);
                  }}
                >
                  עדכון חיבור מחשבון Xiaomi
                </button>
                <button
                  onClick={() => {
                    setSettings(false);
                    setEnroll(device);
                  }}
                >
                  עדכון כתובת או אסימון ידנית
                </button>
                {confirm ? (
                  <button
                    disabled={operation.busy}
                    onClick={() =>
                      void perform(
                        device.name,
                        async () => {
                          await api('/devices/' + id, none, 'DELETE');
                          setSettings(false);
                          reload();
                        },
                        () => ({ message: 'המטהר הוסר מ־HomeHub.', tone: 'success' }),
                      )
                    }
                  >
                    אישור הסרה מ־HomeHub
                  </button>
                ) : (
                  <button onClick={() => setConfirm(true)}>הסרת מטהר</button>
                )}
              </div>
            )}
          </DeviceDialog>
        )}
        {!mount && showXiaomi && (
          <XiaomiWizard
            close={() => setShowXiaomi(false)}
            manual={() => {
              setShowXiaomi(false);
              setEnroll('new');
            }}
            imported={deviceId => {
              if (deviceId) select(deviceId);
              reload();
            }}
          />
        )}
        {!mount && enroll && (
          <Enrollment
            existing={enroll === 'new' ? undefined : enroll}
            close={() => setEnroll(undefined)}
            saved={id => {
              select(id);
              setEnroll(undefined);
              setFeedback({ tone: 'success' });
              operation.setNotice('המטהר נוסף לאחר קריאה מאומתת.');
              reload();
            }}
          />
        )}
        <footer>שליטה מקומית · הנתונים נקראים מהמטהר</footer>
      </main>
      <NoticeStack dialog={Boolean(settings && device)}>
        <FloatingNotice
          kind="warning"
          message={
            device && (stream.freshness === 'stale' || stream.freshness === 'unavailable')
              ? freshnessLabel(stream)
              : undefined
          }
        />
        <FloatingNotice
          message={operation.busy ? pendingMessage : operation.notice}
          kind={operation.busy ? 'pending' : feedback.tone}
          source={feedback.source}
          onDismiss={dismissNotice}
        />
      </NoticeStack>
    </>
  );
}

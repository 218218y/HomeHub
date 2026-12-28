import { WeekdayPicker } from '../../../shared/ui/react/WeekdayPicker.tsx';
import { weekOrder, weekdayNames } from '../../../shared/ui/react/week.ts';
import { useCallback, useState } from 'react';
import { array, bool, decode, num, object, str } from '../../../shared/ui/react/device-client.ts';
import { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { api, modeNames, type Device } from './contracts.ts';
import { RangeControl, coverage } from './controls.tsx';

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
/** AirCare keeps the days as bits, and the first bit is Sunday. */
const dayBit = (day: number) => 1 << ((day + 1) % 7);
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

function RowButtons({ busy, edit, remove }: { busy: boolean; edit: () => void; remove: () => void }) {
  const { ask, confirmation } = useConfirmation();
  return (
    <div className="schedule-buttons">
      <button disabled={busy} onClick={edit}>
        עריכה
      </button>
      <button
        disabled={busy}
        onClick={async () => {
          if (await ask('להסיר את התזמון?')) remove();
        }}
      >
        הסרה
      </button>
      {confirmation}
    </div>
  );
}

export function Schedules({ device, control }: { device: Device; control: boolean }) {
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
                  {weekOrder
                    .filter(day => row.value!.days & dayBit(day))
                    .map(day => weekdayNames[day])
                    .join(' ')}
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
                <RowButtons
                  busy={operation.busy}
                  edit={() => setDraft({ row, value: { ...row.value! } })}
                  remove={() => void change(row, null)}
                />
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
          <WeekdayPicker
            label="ימי השבוע"
            chosen={day => Boolean(draft.value.days & dayBit(day))}
            toggle={day => setDraft({ ...draft, value: { ...draft.value, days: draft.value.days ^ dayBit(day) } })}
          />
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

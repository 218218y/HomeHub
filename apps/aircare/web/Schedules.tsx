import { scheduleTarget } from '../../../shared/ui/react/schedule-link.ts';
import { useCallback, useState } from 'react';
import { CardActions, DayMarks, Sign } from '../../../shared/ui/react/device-screens.tsx';
import { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { weekOrder } from '../../../shared/ui/react/week.ts';
import { api, type Device } from './contracts.ts';
import { dayBit, scheduleState, scheduleSummary, scheduleTime } from './schedule.ts';
import type { ScheduleRow, ScheduleValue } from './schedule.ts';
import { ScheduleEditor } from './ScheduleEditor.tsx';
import { signs } from './signs.ts';

const outcomes: Record<string, string> = { verified: 'בוצע ואומת', rejected: 'לא בוצע', partial: 'בוצע חלקית' };

function ScheduleCard({
  row,
  value,
  control,
  busy,
  edit,
  copy,
  toggle,
  remove,
}: {
  row: ScheduleRow;
  value: ScheduleValue;
  control: boolean;
  busy: boolean;
  edit: () => void;
  copy: () => void;
  toggle: () => void;
  remove: () => void;
}) {
  const last = row.last && `${outcomes[row.last.outcome] ?? 'לא אומת'} · ${nearTime(row.last.at)}`;
  return (
    <article {...scheduleTarget(row.id)} className="schedule-card" aria-label={value.name} data-enabled={value.enabled}>
      <span className="schedule-sign" data-on={value.power}>
        <Sign path={value.power ? signs.air : signs.power} />
      </span>
      <div className="schedule-what">
        <h3 dir="auto">{value.name}</h3>
        <p>
          {scheduleSummary(value)}
          {value.sensor && ' · בתנאי PM2.5 ≥ ' + value.threshold}
        </p>
      </div>
      <div className="schedule-when">
        <strong dir="ltr">{scheduleTime(value.minute)}</strong>
        {value.date ? <bdi>{value.date}</bdi> : <DayMarks days={weekOrder.filter(day => value.days & dayBit(day))} />}
      </div>
      <button
        type="button"
        className="switch"
        role="switch"
        aria-checked={value.enabled}
        aria-label="תזמון פעיל"
        disabled={!control || busy}
        onClick={toggle}
      />
      <footer className="card-actions">
        <p>{[row.pending && 'ממתין לאישור', last || 'עדיין לא הופעל'].filter(Boolean).join(' · ')}</p>
        {control && <CardActions disabled={busy} edit={edit} copy={copy} remove={remove} />}
      </footer>
    </article>
  );
}

/** What the household should know about the list before it reads it. */
function ListNotes({ state, empty }: { state: ReturnType<typeof scheduleState>; empty: boolean }) {
  if (!state.configured) return <p className="empty">תזמונים יהיו זמינים אחרי חיבור המחשב לסנכרון הבית.</p>;
  return (
    <>
      {state.scheduleProtocol !== 2 && <p className="mode-note">עדכנו את Platform כדי לתזמן גם מצב פעולה ועוצמה.</p>}
      {state.schedules.some(item => item.conflict) && (
        <p role="alert">שינוי בתזמון התנגש עם עריכה אחרת. ברשימה מופיע הערך המשותף.</p>
      )}
      {state.schedules.some(item => item.pending && item.value === null) && (
        <p role="status">הסרת תזמון ממתינה לאישור בענן.</p>
      )}
      {empty && <p className="empty">אין תזמונים שמורים למטהר הזה.</p>}
    </>
  );
}

export function Schedules({ device, control, devices }: { device: Device; control: boolean; devices: Device[] }) {
  const [epoch, setEpoch] = useState(0);
  const [draft, setDraft] = useState<{ row?: ScheduleRow; value: ScheduleValue }>();
  const operation = useOperation();
  const { ask, confirmation } = useConfirmation();
  const load = useCallback(
    (signal: AbortSignal) => api('/schedules', scheduleState, 'GET', undefined, signal),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [epoch],
  );
  const state = usePolling(load, 3500).value;
  const rows = state?.schedules.filter(item => (item.value ?? item.rejectedValue)?.device === device.id) ?? [];
  const change = (row: ScheduleRow | undefined, value: ScheduleValue | null) =>
    void operation.perform(async () => {
      await api('/schedules', scheduleState, 'POST', {
        id: row?.id ?? crypto.randomUUID(),
        value,
        revision: row?.revision ?? 0,
        editId: row?.editId ?? null,
      });
      setDraft(undefined);
      setEpoch(count => count + 1);
    });
  const failure = operation.notice && <p role="alert">{operation.notice}</p>;
  if (draft)
    return (
      <>
        <ScheduleEditor
          device={device}
          existing={Boolean(draft.row)}
          initial={draft.value}
          devices={devices}
          dated={state?.dated === true}
          extended={state?.scheduleProtocol === 2}
          busy={operation.busy}
          save={value => change(draft.row, value)}
          close={() => setDraft(undefined)}
        />
        {failure}
      </>
    );
  const fresh: ScheduleValue = {
    device: device.id,
    model: device.model,
    name: 'הפעלת מטהר',
    minute: 480,
    days: 127,
    power: true,
    enabled: true,
  };
  return (
    <section className="screen aircare-schedules">
      <header className="screen-head">
        <div>
          <h2 data-page-entry>תזמונים</h2>
          <p>
            <span>{state?.fresh ? 'מסונכרן' : state?.configured ? 'ממתין לסנכרון' : 'ממתין לחיבור'}</span> · לפי שעון
            ישראל, ממחשב בבית שיש לו גישה למטהר
          </p>
        </div>
        {control && state?.configured && (
          <button className="primary" onClick={() => setDraft({ value: fresh })}>
            <Sign path={signs.add} />
            הוסף תזמון
          </button>
        )}
      </header>
      {state && <ListNotes state={state} empty={rows.length === 0} />}
      {failure}
      <div className="schedule-list">
        {rows.map(row =>
          row.value ? (
            <ScheduleCard
              key={row.id}
              row={row}
              value={row.value}
              control={control}
              busy={operation.busy}
              edit={() => setDraft({ row, value: row.value! })}
              copy={() => setDraft({ value: { ...row.value!, name: row.value!.name.slice(0, 57) + ' · עותק' } })}
              toggle={() => change(row, { ...row.value!, enabled: !row.value!.enabled })}
              remove={async () => {
                if (await ask('להסיר את התזמון?')) change(row, null);
              }}
            />
          ) : (
            row.conflict &&
            row.rejectedValue && (
              <div className="panel schedule-rejected" key={row.id}>
                <span>{row.rejectedValue.name} · השינוי נדחה</span>
                {control && (
                  <button disabled={operation.busy} onClick={() => setDraft({ row, value: row.rejectedValue! })}>
                    ערוך מחדש
                  </button>
                )}
              </div>
            )
          ),
        )}
      </div>
      {confirmation}
    </section>
  );
}

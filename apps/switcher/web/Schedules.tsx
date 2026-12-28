import { WeekdayPicker } from '../../../shared/ui/react/WeekdayPicker.tsx';
import { useEffect, useState } from 'react';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import type { Ask } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, dateTime, plan, result, results, weekdays } from './contracts.ts';
import type { Device, Plan, Slot } from './contracts.ts';
import { heading } from './format.ts';

type Draft = Pick<Slot, 'start' | 'end' | 'days'>;
const initial: Draft = { start: '', end: '', days: [] };
function details(item: Slot) {
  if (item.start_at && item.end_at)
    return (
      'חד־פעמי · ' +
      dateTime.format(new Date(item.start_at)) +
      ' עד ' +
      dateTime.format(new Date(item.end_at)) +
      (Date.parse(item.end_at) < Date.now() ? ' · חלף' : '')
    );
  return (
    weekdays
      .filter(([id]) => item.days.includes(id))
      .map(([, day]) => day)
      .join(' · ') + (item.end < item.start ? ' · כיבוי ביום הבא' : '')
  );
}
function scheduleQuestion(values: Draft, items: Slot[], id?: string) {
  const minute = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
  const windows = (item: Draft) =>
    item.days.map(day => ({
      start: day * 1440 + minute(item.start),
      end: day * 1440 + minute(item.end) + (item.end < item.start ? 1440 : 0),
    }));
  const requested = windows(values);
  const overlap = items.some(
    item =>
      item.id !== id &&
      item.enabled &&
      windows(item).some(existing =>
        requested.some(range =>
          [-10080, 0, 10080].some(week => range.start + week < existing.end && range.end + week > existing.start),
        ),
      ),
  );
  const days = weekdays
    .filter(([day]) => values.days.includes(day))
    .map(([, name]) => name)
    .join(' · ');
  return (
    `לשמור הפעלה ב־${values.start} וכיבוי ב־${values.end}${values.end < values.start ? ' ביום הבא' : ''} בימים ${days}?` +
    (overlap ? '\nחלון הפעולה חופף לתזמון שבועי פעיל אחר במכשיר.' : '')
  );
}
export function Schedules({
  device,
  connected,
  writable,
  operation,
  ask,
}: {
  device: Device;
  connected: boolean;
  writable: boolean;
  operation: ReturnType<typeof useOperation>;
  ask: Ask;
}) {
  const endpoint = `devices/${device.id}/schedules`;
  const [schedule, setSchedule] = useState<Plan>();
  const [draft, setDraft] = useState<Draft>(initial);
  const [edit, setEdit] = useState<string>();
  const [error, setError] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const { setNotice } = operation;
  useEffect(() => {
    const stop = new AbortController();
    setError('');
    if (connected)
      void api(endpoint, plan, 'GET', undefined, stop.signal)
        .then(value => {
          if (!stop.signal.aborted) setSchedule(value);
        })
        .catch((cause: Error) => {
          if (!stop.signal.aborted) {
            setError(cause.message);
            setNotice(cause.message, true);
          }
        });
    return () => stop.abort();
  }, [endpoint, connected, setNotice]);
  const readonly = !writable || !connected || !device.online || Boolean(error) || operation.busy;
  function mutate(suffix: string, method: string, body: unknown, after?: () => void) {
    void operation.perform(
      async () => {
        setSchedule(undefined);
        const reply = await api(endpoint + suffix, result, method, body);
        if (reply.result === 'verified') after?.();
        setSchedule(await api(endpoint, plan));
        return reply;
      },
      reply => results[reply.result] ?? reply.result,
      reply => reply.result !== 'verified',
    );
  }
  return (
    <>
      <p>התזמונים נשמרים ומופעלים במכשיר.</p>
      <button
        disabled={!connected || operation.busy}
        onClick={() =>
          void operation.perform(async () => {
            setSchedule(undefined);
            setError('');
            setSchedule(await api(endpoint, plan));
          })
        }
      >
        רענון מהמכשיר
      </button>
      {schedule ? (
        <>
          <p>קריאה אחרונה · {dateTime.format(schedule.read_at * 1000)}</p>
          <ul className="schedule-list">
            {schedule.items.map(item => (
              <li key={item.id}>
                <div>
                  <strong dir="ltr">
                    {item.start} – {item.end}
                  </strong>
                  <small>{details(item)}</small>
                </div>
                <div className="schedule-actions">
                  <button
                    role="switch"
                    aria-label={`תזמון ${item.start} עד ${item.end}`}
                    aria-checked={item.enabled}
                    disabled={readonly || Number(item.id) > 15}
                    onClick={async () => {
                      if (
                        item.enabled ||
                        !item.days.length ||
                        (await ask(scheduleQuestion(item, schedule.items, item.id)))
                      )
                        mutate('/' + item.id, 'PATCH', { revision: schedule.revision, enabled: !item.enabled });
                    }}
                  >
                    {item.enabled ? 'פעיל' : 'מושבת'}
                  </button>
                  {item.editable && (
                    <button
                      disabled={readonly}
                      onClick={() => {
                        setEdit(item.id);
                        setDraft(item);
                        setEditOpen(true);
                      }}
                    >
                      ערוך
                    </button>
                  )}
                  <button
                    disabled={readonly || Number(item.id) > 15}
                    onClick={async () => {
                      if (await ask(`למחוק את התזמון ${item.start}–${item.end} מהמכשיר?`))
                        mutate('/' + item.id, 'DELETE', { revision: schedule.revision });
                    }}
                  >
                    מחק
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {!schedule.items.length && <p>אין תזמונים במכשיר.</p>}
          {writable && (
            <details open={editOpen} onToggle={e => setEditOpen(e.currentTarget.open)}>
              <summary>{edit ? 'עריכת תזמון באותו חריץ' : 'תזמון שבועי חדש'}</summary>
              <form
                className="fields"
                onSubmit={async e => {
                  e.preventDefault();
                  if (!draft.days.length || draft.start === draft.end) {
                    setNotice('בחרו ימים ושעות הפעלה וכיבוי שונות.', true);
                    return;
                  }
                  if (!(await ask(scheduleQuestion(draft, schedule.items, edit)))) return;
                  const { start, end, days } = draft;
                  mutate(
                    edit ? '/' + edit : '',
                    edit ? 'PUT' : 'POST',
                    { start, end, days, revision: schedule.revision },
                    () => {
                      setEdit(undefined);
                      setDraft(initial);
                    },
                  );
                }}
              >
                <fieldset className="fields" disabled={readonly}>
                  <div className="time-fields">
                    <label>
                      שעת הפעלה
                      <input
                        type="time"
                        required
                        value={draft.start}
                        onChange={e => setDraft({ ...draft, start: e.target.value })}
                      />
                    </label>
                    <label>
                      שעת כיבוי
                      <input
                        type="time"
                        required
                        value={draft.end}
                        onChange={e => setDraft({ ...draft, end: e.target.value })}
                      />
                    </label>
                  </div>
                  <fieldset className="days">
                    <legend>ימים</legend>
                    <WeekdayPicker
                      chosen={day => draft.days.includes(day)}
                      toggle={day =>
                        setDraft({
                          ...draft,
                          days: draft.days.includes(day)
                            ? draft.days.filter(value => value !== day)
                            : [...draft.days, day],
                        })
                      }
                    />
                  </fieldset>
                  <div className="schedule-actions">
                    <button type="button" onClick={() => setDraft({ ...draft, days: [0, 1, 2, 3, 4, 5, 6] })}>
                      כל השבוע
                    </button>
                    <button type="button" onClick={() => setDraft({ ...draft, days: [6, 0, 1, 2, 3] })}>
                      א׳–ה׳
                    </button>
                    <button className="primary">שמירה במכשיר</button>
                    <button
                      type="button"
                      onClick={() => {
                        setEdit(undefined);
                        setDraft(initial);
                      }}
                    >
                      תזמון חדש
                    </button>
                  </div>
                </fieldset>
              </form>
            </details>
          )}
        </>
      ) : (
        <p>רשימת התזמונים טרם נקראה.</p>
      )}
    </>
  );
}

export function Calendar({
  devices,
  connected,
  open,
}: {
  devices: Device[];
  connected: boolean;
  open: (id: string) => void;
}) {
  const [groups, setGroups] = useState<{ id: string; plan?: Plan; error?: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [view, setView] = useState('list');
  const [device, setDevice] = useState('');
  const [enabled, setEnabled] = useState(false);
  const ids = devices
    .filter(item => item.schedules)
    .map(item => item.id)
    .join(',');
  useEffect(() => {
    const stop = new AbortController();
    async function read() {
      setLoading(true);
      const groups = [];
      for (const id of ids.split(',').filter(Boolean)) {
        if (stop.signal.aborted) return;
        try {
          groups.push({
            id,
            plan: await api(`devices/${id}/schedules?cached=${!refresh}`, plan, 'GET', undefined, stop.signal),
          });
        } catch (error) {
          groups.push({ id, error: error instanceof Error ? error.message : 'קריאת התזמונים נכשלה.' });
        }
      }
      if (!stop.signal.aborted) {
        setGroups(groups);
        setLoading(false);
      }
    }
    if (connected) void read();
    return () => stop.abort();
  }, [ids, refresh, connected]);
  const rows = groups.flatMap(group => {
    const target = devices.find(item => item.id === group.id);
    return target && (!device || device === group.id)
      ? [{ ...group, device: target, items: group.plan?.items.filter(item => !enabled || item.enabled) ?? [] }]
      : [];
  });
  return (
    <>
      <div className="toolbar">
        <select aria-label="בחירת מכשיר" value={device} onChange={e => setDevice(e.target.value)}>
          <option value="">כל המכשירים</option>
          {devices
            .filter(item => item.schedules)
            .map(item => (
              <option key={item.id} value={item.id}>
                {heading(item)}
              </option>
            ))}
        </select>
        <select aria-label="תצוגת תזמונים" value={view} onChange={e => setView(e.target.value)}>
          <option value="list">רשימה</option>
          <option value="week">לוח שבועי</option>
        </select>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          פעילים בלבד
        </label>
        <button disabled={!connected || loading} onClick={() => setRefresh(refresh + 1)}>
          רענון מהמכשירים
        </button>
      </div>
      {loading && connected && <p role="status">טוען תזמונים…</p>}
      {view === 'week' && (
        <>
          <div className="week">
            {weekdays.map(([day, name]) => (
              <section key={day} className="week-day">
                <strong>{name}</strong>
                {rows
                  .flatMap(row => row.items.filter(item => item.days.includes(day)).map(item => ({ row, item })))
                  .sort((a, b) => a.item.start.localeCompare(b.item.start))
                  .map(({ row, item }) => (
                    <button
                      key={row.id + '/' + item.id}
                      className="calendar-entry"
                      data-inactive={!item.enabled}
                      disabled={!connected || !row.device.online}
                      onClick={() => open(row.id)}
                    >
                      {item.start}–{item.end} · {heading(row.device)}
                    </button>
                  ))}
              </section>
            ))}
          </div>
          <small>תזמונים חד־פעמיים מוצגים ברשימה.</small>
        </>
      )}
      {rows.map(row => (
        <section key={row.id}>
          <h3>{heading(row.device)}</h3>
          <p>
            {row.error ??
              (row.plan
                ? 'קריאה מהמכשיר · ' +
                  dateTime.format(row.plan.read_at * 1000) +
                  (!connected || Date.now() - row.plan.read_at * 1000 > 180000 ? ' · נדרש רענון' : '')
                : '')}
          </p>
          {view === 'list' && (
            <ul className="schedule-list">
              {row.items.map(item => (
                <li key={item.id}>
                  <button disabled={!connected || !row.device.online} onClick={() => open(row.id)}>
                    {item.start}–{item.end}
                  </button>
                  <small>{details(item)}</small>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </>
  );
}

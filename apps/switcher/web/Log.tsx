import { useEffect, useState } from 'react';
import { downloadJson } from '../../../shared/ui/react/device-client.ts';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { clockTime, nearDay, nearTime } from '../../../shared/ui/react/near-time.ts';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, history, labels, result, type Alert, type Log as SharedLog, type LogEvent } from './contracts.ts';
import { resultText } from './format.ts';
import { Icon, type IconName } from './icons.tsx';
import { ranText } from './words.ts';

const actionText = (event: { action: string }) => labels[event.action] ?? event.action;
const sign = (action: string): IconName =>
  action.startsWith('schedule') ? 'schedules' : action === 'on' || action === 'off' ? 'power' : 'timer';
const sources = {
  homehub: 'HomeHub',
  person: 'ידני: לחצן המתג או אפליקציה אחרת',
  auto_shutdown: 'כיבוי אוטומטי',
  schedule: 'תזמון ששמור במתג',
  timer: 'טיימר',
  unseen: 'השתנה כשלא התקבלו דיווחים מהמתג',
  unknown: 'מקור לא ידוע',
};
const places = { this: 'במחשב זה', home: 'במחשב הבית', other: 'במחשב אחר' };
const sourceOf = (event: LogEvent) =>
  event.result !== 'observed' ? 'homehub' : event.cause && event.cause in sources ? event.cause : 'unknown';
function sourceText(event: LogEvent) {
  const source = sourceOf(event);
  const place = source === 'homehub' ? ' ' + (places[event.place as keyof typeof places] ?? places.other) : '';
  return sources[source as keyof typeof sources] + place + (event.seconds ? ` · אחרי ${ranText(event.seconds)}` : '');
}
const outcomes = {
  observed: 'דווח מהמתג',
  verified: 'אומתו',
  unverified: 'טרם אומתו',
  failed: 'נכשלו',
  pending: 'בתהליך',
};

/** What was asked of the devices and what they did by themselves or by a hand. What still waits for a look at the device stands first. */
export function Log({
  alerts,
  connected,
  viewOnly,
  operation,
  refresh,
}: {
  alerts: Alert[];
  connected: boolean;
  viewOnly: boolean;
  operation: ReturnType<typeof useOperation>;
  refresh: (id: string) => void;
}) {
  const { ask, confirmation } = useConfirmation();
  const disabled = !connected || operation.busy;
  return (
    <section className="screen">
      {alerts.length > 0 && (
        <section className="alerts" aria-label="ממתין לבדיקה">
          <header className="screen-head">
            <div>
              <h2>ממתין לבדיקה</h2>
              <p>התוצאה של הפעולות האלה לא אומתה. בדקו את המכשיר לפני שתחזרו עליהן.</p>
            </div>
          </header>
          {alerts.map(event => (
            <article className="alert" key={event.id}>
              <Icon name="warning" />
              <div>
                <h3 dir="auto">
                  {event.name} · {actionText(event)}
                </h3>
                <p>
                  {nearTime(event.at * 1000)} · {resultText(event)}
                </p>
              </div>
              <div className="actions">
                {['off', 'on', 'timer'].includes(event.action) && (
                  <button disabled={disabled} onClick={() => refresh(event.device_id)}>
                    בדוק מצב
                  </button>
                )}
                <button
                  disabled={disabled || viewOnly}
                  onClick={async () => {
                    if (await ask('לסגור את ההתראה לאחר בדיקת המכשיר?'))
                      void operation.perform(() => api(`alerts/${event.id}`, result, 'PATCH', {}), 'ההתראה נסגרה');
                  }}
                >
                  סגירה לאחר בדיקה
                </button>
              </div>
            </article>
          ))}
        </section>
      )}
      <History busy={operation.busy} />
      {confirmation}
    </section>
  );
}

function useHistory(busy: boolean) {
  const [log, setLog] = useState<SharedLog>();
  const [error, setError] = useState('');
  useEffect(() => {
    // Read once more after each command, which adds a line of its own.
    if (busy) return;
    const stop = new AbortController();
    const read = () =>
      api('history', history, 'GET', undefined, stop.signal)
        .then(value => {
          if (stop.signal.aborted) return;
          setLog(value);
          setError('');
        })
        .catch((cause: Error) => {
          if (!stop.signal.aborted) setError(cause.message);
        });
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await read();
      if (!stop.signal.aborted) timer = setTimeout(() => void poll(), 15000);
    }
    void poll();
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [busy]);
  return { log, error };
}

function History({ busy }: { busy: boolean }) {
  const { log, error } = useHistory(busy);
  const events = log?.events;
  const [query, setQuery] = useState('');
  const [outcome, setOutcome] = useState('');
  const [source, setSource] = useState('');
  const term = query.trim().toLocaleLowerCase('he-IL');
  const days = new Map<string, LogEvent[]>();
  for (const event of events ?? []) {
    if ((outcome && event.result !== outcome) || (source && sourceOf(event) !== source)) continue;
    if (!`${event.name} ${actionText(event)} ${sourceText(event)}`.toLocaleLowerCase('he-IL').includes(term)) continue;
    const day = nearDay(event.at * 1000);
    const known = days.get(day);
    if (known) known.push(event);
    else days.set(day, [event]);
  }
  return (
    <>
      <header className="screen-head">
        <div>
          <h2 data-page-entry>יומן פעולות</h2>
          <p>
            כל הדלקה וכיבוי, גם אלה שלא נעשו מכאן, לפי הדיווחים של המתג עצמו.
            {log?.shared && ' היומן משותף לכל מחשבי הבית ומתעדכן ביניהם בערך פעם ברבע שעה.'}
          </p>
        </div>
        <button disabled={!events} onClick={() => downloadJson('switcher-history.json', events)}>
          ייצוא יומן
        </button>
      </header>
      <div className="tools">
        <label className="search">
          <Icon name="search" />
          <input
            aria-label="סינון לפי מכשיר או פעולה"
            placeholder="מכשיר או פעולה"
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </label>
        <select aria-label="סינון לפי מקור" value={source} onChange={event => setSource(event.target.value)}>
          <option value="">כל המקורות</option>
          {Object.entries(sources).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <select aria-label="סינון לפי תוצאה" value={outcome} onChange={event => setOutcome(event.target.value)}>
          <option value="">כל התוצאות</option>
          {Object.entries(outcomes).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {error && <p role="status">{error}</p>}
      {events && !days.size && <p className="empty">אין פעולות בתצוגה זו.</p>}
      {[...days].map(([day, items]) => (
        <section className="panel log-day" key={day} aria-label={day}>
          <h3>{day}</h3>
          <ul>
            {items.map(event => (
              <li key={event.id} data-result={event.result}>
                <Icon name={sign(event.action)} />
                <strong dir="auto">{event.name}</strong>
                <span>
                  {actionText(event)}
                  <small className="event-origin">{sourceText(event)}</small>
                  {event.result !== 'verified' && event.result !== 'observed' && <small>{resultText(event)}</small>}
                </span>
                <time>{clockTime(event.at * 1000)}</time>
                {event.result === 'verified' && (
                  <span className="confirmed" role="img" aria-label="אומת" title="אומת מול המכשיר">
                    <Icon name="done" />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

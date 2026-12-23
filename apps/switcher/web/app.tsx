import { HomeShortcutSettings, ShortcutCard, ShortcutSurface } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useEffect, useRef, useState } from 'react';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { downloadJson, jsonObject, num, object, viewOnlyPage } from '../../../shared/ui/react/device-client.ts';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import {
  DeviceDialog,
  freshnessLabel,
  useDeviceFeed,
  useOperation,
  useTheme,
} from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { api, connect, dateTime, history, labels, mount, result, results, setting, snapshot } from './contracts.ts';
import type { ActionEvent, Device } from './contracts.ts';
import { Calendar, Schedules } from './Schedules.tsx';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const filters = { all: 'הכול', on: 'פעילים', favorite: 'מועדפים' };
type Filter = keyof typeof filters;
const filterOk = (value: unknown): value is Filter => typeof value === 'string' && Object.hasOwn(filters, value);
const heading = (device: Device) => device.alias || device.name;
const resultText = (reply: { result: string }) => results[reply.result] ?? reply.result;
const showState = (state: unknown) => (state === 'on' ? 'פעיל' : state === 'off' ? 'כבוי' : 'מצב לא ידוע');
const endpoint = (device: Device, action: string) => `devices/${device.id}/${action}`;
type Panel =
  | { kind: 'settings' | 'timer' | 'auto' | 'schedule'; id: string }
  | { kind: 'calendar' | 'alerts' | 'history' | 'diagnostics' | 'backup' };

function AutoShutdown({
  device,
  connected,
  writable,
  operation,
}: {
  device: Device;
  connected: boolean;
  writable: boolean;
  operation: ReturnType<typeof useOperation>;
}) {
  const [seconds, setSeconds] = useState<number | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [minutes, setMinutes] = useState(61);
  const [retry, setRetry] = useState(0);
  const { setNotice } = operation;
  const path = endpoint(device, 'auto-shutdown');
  function record(value: number | null) {
    setSeconds(value);
    setEnabled(Boolean(value));
    if (value) setMinutes(Math.ceil(value / 60));
  }
  useEffect(() => {
    const stop = new AbortController();
    setSeconds(null);
    if (connected)
      void api(path, setting, 'GET', undefined, stop.signal)
        .then(reply => {
          if (!stop.signal.aborted) record(reply.seconds);
        })
        .catch((cause: Error) => {
          if (!stop.signal.aborted) setNotice(cause.message, true);
        });
    return () => stop.abort();
  }, [path, connected, retry, setNotice]);
  return (
    <form
      className="fields"
      onSubmit={e => {
        e.preventDefault();
        if (seconds === null || (!enabled && !confirm('לבטל כיבוי אוטומטי בשקע גם בהדלקות עתידיות?'))) return;
        const expected_seconds = seconds;
        void operation.perform(
          async () => {
            setSeconds(null);
            const reply = await api(path, setting, 'PATCH', { minutes: enabled ? minutes : 0, expected_seconds });
            record(reply.seconds);
            return reply;
          },
          reply => results[reply.result ?? 'unverified'] ?? reply.result ?? '',
          reply => reply.result !== 'verified',
        );
      }}
    >
      <p>ההגדרה נשמרת בשקע וחלה גם על הדלקות עתידיות.</p>
      <p role="status">
        {seconds === null
          ? 'מצב הכיבוי טרם נקרא'
          : seconds === 0
            ? 'ללא הגבלת זמן'
            : `מוגדר בשקע · ${Math.floor(seconds / 60)} דקות ו־${seconds % 60} שניות`}
      </p>
      <fieldset disabled={!connected || !writable || seconds === null || operation.busy} className="fields">
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          כיבוי אוטומטי פעיל
        </label>
        <label>
          דקות מהדלקה
          <input
            disabled={!enabled}
            type="number"
            min="1"
            max="1440"
            required
            value={minutes}
            onChange={e => setMinutes(Number(e.target.value))}
          />
        </label>
        <div className="schedule-actions">
          {[61, 90, 120].map(value => (
            <button key={value} disabled={!enabled} type="button" onClick={() => setMinutes(value)}>
              {value} דק׳
            </button>
          ))}
          <button className="primary">שמירה בשקע</button>
        </div>
      </fieldset>
      <button type="button" disabled={!connected || operation.busy} onClick={() => setRetry(retry + 1)}>
        רענון
      </button>
    </form>
  );
}

function History() {
  const [events, setEvents] = useState<ActionEvent[]>();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [state, setState] = useState('');
  useEffect(() => {
    const stop = new AbortController();
    void api('history', history, 'GET', undefined, stop.signal)
      .then(setEvents)
      .catch((cause: Error) => {
        if (!stop.signal.aborted) setError(cause.message);
      });
    return () => stop.abort();
  }, []);
  const filtered = events?.filter(
    item =>
      (!state || item.result === state) &&
      (item.name + ' ' + (labels[item.action] ?? item.action))
        .toLocaleLowerCase('he-IL')
        .includes(query.trim().toLocaleLowerCase('he-IL')),
  );
  return (
    <>
      <div className="toolbar">
        <input
          aria-label="סינון לפי מכשיר או פעולה"
          type="search"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <select aria-label="סינון לפי תוצאה" value={state} onChange={e => setState(e.target.value)}>
          <option value="">כל התוצאות</option>
          {Object.entries(results).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <button disabled={!events} onClick={() => downloadJson('switcher-history.json', events)}>
          ייצוא יומן
        </button>
      </div>
      {error && <p role="status">{error}</p>}
      <ul className="history-list">
        {filtered?.map(item => (
          <li key={item.id}>
            {dateTime.format(item.at * 1000)} · {item.name} · {labels[item.action] ?? item.action}
            <small>
              #{item.id} · {results[item.result] ?? item.result}
              {item.finished ? ' · הסתיים ' + dateTime.format(item.finished * 1000) : ''}
            </small>
          </li>
        ))}
      </ul>
      {filtered?.length === 0 && <p>אין פעולות בתצוגה זו.</p>}
    </>
  );
}

function Diagnostics() {
  const [data, setData] = useState<Record<string, unknown>>();
  const [error, setError] = useState('');
  useEffect(() => {
    const stop = new AbortController();
    void api('diagnostics', jsonObject, 'GET', undefined, stop.signal)
      .then(setData)
      .catch((cause: Error) => {
        if (!stop.signal.aborted) setError(cause.message);
      });
    return () => stop.abort();
  }, []);
  return data ? (
    <>
      <p>
        Switcher {String(data.version)} · aioswitcher {String(data.aioswitcher)}
      </p>
      <p>
        גילוי · {data.ready ? 'מאזין' : 'ממתין'} · ניסיונות התאוששות {String(data.discovery_restarts)}
      </p>
      <p>
        אחסון · {data.storage_error ? 'נרשמה תקלה' : 'פעיל'} · התראות {String(data.alerts)}
      </p>
      <ul className="history-list">
        {Array.isArray(data.devices) &&
          data.devices.filter(object).map((device, index) => (
            <li key={index}>
              {String(device.model)} · {device.online ? 'זוהה' : 'לא זמין'} · TCP{' '}
              {device.tcp === null ? 'טרם נבדק' : device.tcp ? 'תקין' : 'נכשל'}
              {device.auth_required ? ' · נדרש מפתח' : ''}
            </li>
          ))}
      </ul>
      <p>אם מכשיר אינו מתגלה, בדקו את הרשת המקומית וכללי UDP בחומת האש.</p>
      <button onClick={() => downloadJson('switcher-diagnostics.json', data)}>הורדת דוח</button>
    </>
  ) : (
    <p role="status">{error || 'טוען אבחון…'}</p>
  );
}

const noDevices: never[] = [];

export function App() {
  const shortcut = shortcutMode();
  const feed = useDeviceFeed(connect, snapshot, 16000);
  const connected = feed.freshness === 'current';
  const devices = feed.value?.devices ?? noDevices;
  const alerts = feed.value?.alerts ?? [];
  const operation = useOperation();
  const [filter, setFilter] = useState<Filter>(() => {
    try {
      const saved = localStorage.getItem('switcher-filter');
      return filterOk(saved) ? saved : 'all';
    } catch {
      return 'all';
    }
  });
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<Panel>();
  const { theme, setTheme } = useTheme();
  const readonly = Boolean(mount);
  usePageRole();
  const viewOnly = viewOnlyPage();
  const summaryAt = useRef(-Infinity);
  const fetchingSummary = useRef(false);
  const [summaryFailed, setSummaryFailed] = useState(false);
  function openPanel(next?: Panel) {
    setPanel(next);
  }
  useEffect(() => {
    if (!shortcut)
      try {
        localStorage.setItem('switcher-filter', filter);
      } catch {
        /* The choice still applies in this page. */
      }
  }, [filter, shortcut]);
  useEffect(() => {
    const missing = devices.some(
      device =>
        device.online &&
        !device.busy &&
        ((device.auto_shutdown && device.auto_seconds === null) ||
          (device.schedules && (!device.schedule_summary || device.schedule_summary.stale))),
    );
    if (!missing && connected) setSummaryFailed(false);
    if (shortcut || !connected || !missing) return;
    let next: number;
    function refresh() {
      window.clearTimeout(next);
      if (document.hidden) return;
      const remaining = 30000 - (performance.now() - summaryAt.current);
      if (remaining > 0 || fetchingSummary.current) {
        next = window.setTimeout(refresh, Math.max(1000, remaining));
        return;
      }
      summaryAt.current = performance.now();
      fetchingSummary.current = true;
      void api('summary', result)
        .then(
          reply => setSummaryFailed(reply.result !== 'ready'),
          () => setSummaryFailed(true),
        )
        .finally(() => {
          fetchingSummary.current = false;
        });
      next = window.setTimeout(refresh, 30000);
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(next);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [connected, devices, shortcut]);
  const available = connected ? devices.filter(device => device.online) : [];
  const measured = available.filter(device => device.watts !== null);
  const term = query.trim().toLocaleLowerCase('he-IL');
  const shown = devices.filter(
    device =>
      [device.alias, device.name, device.room].some(item => item.toLocaleLowerCase('he-IL').includes(term)) &&
      (filter === 'all' ||
        (filter === 'on' && connected && device.online && device.state === 'on') ||
        (filter === 'favorite' && device.favorite)),
  );
  const selected = panel && 'id' in panel ? devices.find(device => device.id === panel.id) : undefined;
  function power(device: Device, on: boolean, minutes?: number) {
    return operation.perform(
      () => api(endpoint(device, 'power'), result, 'POST', { on, minutes }),
      resultText,
      reply => (reply.outcome?.state ?? reply.result) !== 'verified',
    );
  }
  function refresh(id: string) {
    void operation.perform(
      () => api(`devices/${id}/state`, jsonObject),
      value => 'מצב שנקרא מהמכשיר · ' + showState(value.state),
    );
  }
  const labelsForPanel = {
    settings: 'הגדרות מכשיר',
    timer: 'טיימר במכשיר',
    auto: 'כיבוי אוטומטי בשקע',
    schedule: 'תזמונים במכשיר',
    calendar: 'לוח תזמונים',
    alerts: 'התראות פתוחות',
    history: 'יומן פעולות',
    diagnostics: 'אבחון חיבור',
    backup: 'גיבוי ושחזור',
  };
  if (shortcut) {
    const device = devices.find(item => item.id === shortcut);
    if (!device) return <ShortcutCard name="Switcher" state={feed.value ? 'המכשיר אינו זמין' : 'טוען…'} />;
    const online = connected && device.online;
    const disabled = !online || device.busy || operation.busy;
    return (
      <ShortcutSurface>
        <article
          className="device switcher-shortcut"
          data-state={online ? (device.state ?? 'unknown') : 'offline'}
          aria-label={heading(device)}
        >
          <div className="shortcut-switcher-head">
            <span className="socket" aria-hidden="true">
              <i />
            </span>
            <div className="identity">
              <h3 dir="auto">{heading(device)}</h3>
              <p dir="auto">{[device.room, device.model].filter(Boolean).join(' · ')}</p>
            </div>
          </div>
          <div className="reading">
            <span className="state">
              {!online
                ? 'לא זמין'
                : device.busy
                  ? 'פעולה בתהליך'
                  : device.auth_required
                    ? 'נדרש מפתח Switcher'
                    : showState(device.state)}
            </span>
            {online && typeof device.watts === 'number' && (
              <span className="reading-value" dir="ltr">
                {device.watts} W
              </span>
            )}
            {online && device.state === 'on' && device.remaining && device.remaining !== '00:00:00' && (
              <span>נותרו {device.remaining}</span>
            )}
          </div>
          {device.power && (
            <div className="actions">
              <button
                className="primary"
                disabled={viewOnly || disabled || (device.state !== 'on' && device.state !== 'off')}
                aria-pressed={device.state === 'on'}
                onClick={() => void power(device, device.state !== 'on')}
              >
                {device.state === 'on' ? '⏻ כיבוי' : '⏻ הפעלה'}
              </button>
            </div>
          )}
          {(operation.busy || operation.notice) && (
            <p className="shortcut-card-notice" role="status">
              {operation.busy ? 'מבצע…' : operation.notice}
            </p>
          )}
        </article>
      </ShortcutSurface>
    );
  }
  return (
    <>
      <AppHeader
        title="Switcher"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        subtitle={
          <p className="service" data-connected={connected} role="status">
            {connected && feed.value?.discovery !== 'listening' ? 'ממתין לגילוי' : freshnessLabel(feed)}
          </p>
        }
      >
        <div className="header-tools" role="group" aria-label="חיפוש ופעולות מכשירים">
          <label className="header-search">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="m16 16 5 5" />
            </svg>
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              type="search"
              aria-label="חיפוש מכשיר או חדר"
              placeholder="חיפוש מכשיר או חדר"
            />
          </label>
          <button type="button" onClick={() => openPanel({ kind: 'calendar' })}>
            לוח תזמוני מכשירים
          </button>
          <button type="button" onClick={() => openPanel({ kind: 'alerts' })}>
            התראות{alerts.length ? ' (' + alerts.length + ')' : ''}
          </button>
        </div>
      </AppHeader>
      <main className="frame">
        <ViewOnlyNote />
        <div className="device-summary">
          <dl className="metrics">
            <div>
              <dt>מכשירים</dt>
              <dd>{connected ? devices.length : '—'}</dd>
            </div>
            <div>
              <dt>פעילים</dt>
              <dd>{connected ? available.filter(device => device.state === 'on').length : '—'}</dd>
            </div>
            <div>
              <dt>לא זמינים</dt>
              <dd>{connected ? devices.length - available.length : '—'}</dd>
            </div>
            <div>
              <dt>הספק מדווח</dt>
              <dd dir="ltr">
                {measured.length ? measured.reduce((sum, device) => sum + (device.watts ?? 0), 0) + ' W' : '—'}
              </dd>
            </div>
          </dl>
          <div className="filters" role="group" aria-label="סינון מכשירים">
            {(Object.keys(filters) as Filter[]).map(id => (
              <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
                {filters[id]}
              </button>
            ))}
          </div>
        </div>
        {summaryFailed && <p role="status">רענון פרטי המכשירים נכשל. ייתכן שנתוני התזמונים והכיבוי האוטומטי ישנים.</p>}
        <section className="work" aria-label="מכשירים">
          <div className="grid">
            {shown.map(device => {
              const online = connected && device.online;
              const disabled = !online || device.busy || operation.busy;
              const summary = device.schedule_summary;
              return (
                <article
                  key={device.id}
                  className="device"
                  data-state={online ? (device.state ?? 'unknown') : 'offline'}
                >
                  <div className="device-top">
                    <span className="socket" aria-hidden="true">
                      <i />
                    </span>
                    <button
                      className="favorite"
                      aria-label="מועדף"
                      aria-pressed={Boolean(device.favorite)}
                      disabled={!connected || readonly || operation.busy}
                      onClick={() =>
                        void operation.perform(() =>
                          api(endpoint(device, 'preferences'), result, 'PATCH', { favorite: !device.favorite }),
                        )
                      }
                    >
                      {device.favorite ? '★' : '☆'}
                    </button>
                  </div>
                  <div className="identity">
                    <h3 dir="auto">{heading(device)}</h3>
                    <p dir="auto">{[device.room, device.model].filter(Boolean).join(' · ')}</p>
                  </div>
                  <div className="reading">
                    <span className="state">
                      {!online
                        ? 'לא זמין'
                        : device.busy
                          ? 'פעולה בתהליך'
                          : device.auth_required
                            ? 'נדרש מפתח Switcher'
                            : showState(device.state)}
                    </span>
                    {online && device.watts !== null && (
                      <span className="reading-value" dir="ltr">
                        {device.watts} W
                      </span>
                    )}
                    {online && device.state === 'on' && device.remaining && device.remaining !== '00:00:00' && (
                      <span>נותרו {device.remaining} לפי העדכון האחרון</span>
                    )}
                  </div>
                  <div className="device-details">
                    {online && device.reading_age !== null && (
                      <span>
                        {device.source === 'tcp'
                          ? 'קריאת TCP'
                          : device.source === 'udp'
                            ? 'עדכון מהמכשיר'
                            : 'ממתין לקריאה'}{' '}
                        · לפני {device.reading_age} שנ׳
                        {device.tcp === false && ' · קריאת TCP נכשלה'}
                      </span>
                    )}
                    {device.auto_shutdown && (
                      <button
                        className="quick-auto"
                        disabled={disabled}
                        onClick={() => openPanel({ kind: 'auto', id: device.id })}
                      >
                        כיבוי אוטומטי
                        {online && device.auto_seconds !== null
                          ? device.auto_seconds
                            ? ' · ' + Math.ceil(device.auto_seconds / 60) + ' דק׳'
                            : ' · ללא הגבלה'
                          : ''}
                      </button>
                    )}
                    {summary && (
                      <span>
                        {summary.stale || !connected
                          ? 'נתוני התזמונים דורשים רענון'
                          : summary.active +
                            ' תזמונים פעילים' +
                            (summary.next
                              ? ' · הבא ' +
                                dateTime.format(summary.next.at * 1000) +
                                ' · ' +
                                (labels[summary.next.action] ?? '')
                              : '')}
                      </span>
                    )}
                    {alerts.some(event => event.device_id === device.id) && (
                      <span className="device-alert">פעולה ממתינה לבדיקה</span>
                    )}
                  </div>
                  <div className="actions">
                    {device.power && (
                      <>
                        <button
                          className="primary"
                          disabled={viewOnly || disabled || !['on', 'off'].includes(device.state ?? '')}
                          onClick={() => void power(device, device.state !== 'on')}
                        >
                          {device.state === 'on' ? '⏻ כיבוי' : '⏻ הפעלה'}
                        </button>
                        <button disabled={disabled} onClick={() => refresh(device.id)}>
                          בדוק מצב
                        </button>
                      </>
                    )}
                    {device.timer && (
                      <button
                        disabled={viewOnly || disabled}
                        onClick={() => openPanel({ kind: 'timer', id: device.id })}
                      >
                        טיימר
                      </button>
                    )}
                    {device.schedules && (
                      <button disabled={disabled} onClick={() => openPanel({ kind: 'schedule', id: device.id })}>
                        תזמונים
                      </button>
                    )}
                    <button
                      disabled={!connected || readonly}
                      onClick={() => openPanel({ kind: 'settings', id: device.id })}
                    >
                      הגדרות
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          {!shown.length && (
            <div className="empty">
              <h3>
                {!connected ? freshnessLabel(feed) : devices.length ? 'אין מכשירים בתצוגה זו' : 'ממתין לגילוי מכשירים'}
              </h3>
            </div>
          )}
        </section>
        <footer className="footer">
          <button onClick={() => openPanel({ kind: 'history' })}>יומן פעולות</button>
          <button disabled={readonly} onClick={() => openPanel({ kind: 'diagnostics' })}>
            אבחון חיבור
          </button>
          <button disabled={readonly} onClick={() => openPanel({ kind: 'backup' })}>
            גיבוי ושחזור
          </button>
        </footer>
      </main>
      {panel && (
        <DeviceDialog
          title={labelsForPanel[panel.kind] + (selected ? ' · ' + heading(selected) : '')}
          close={() => openPanel()}
        >
          {panel.kind === 'settings' && (
            <HomeShortcutSettings devices={devices.map(item => ({ id: item.id, name: heading(item) }))} />
          )}
          {panel.kind === 'settings' && selected && (
            <form
              className="fields"
              onSubmit={e => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                void operation.perform(async () => {
                  await api(endpoint(selected, 'preferences'), result, 'PATCH', {
                    alias: data.get('alias'),
                    room: data.get('room'),
                  });
                  setPanel(undefined);
                }, 'ההגדרות נשמרו');
              }}
            >
              <label>
                שם לתצוגה
                <input name="alias" maxLength={70} defaultValue={selected.alias} placeholder={selected.name} />
              </label>
              <label>
                חדר
                <input name="room" maxLength={45} defaultValue={selected.room} />
              </label>
              <button disabled={!connected || operation.busy}>שמירה</button>
            </form>
          )}
          {panel.kind === 'timer' && selected && (
            <form
              className="fields"
              onSubmit={e => {
                e.preventDefault();
                void power(selected, true, Number(new FormData(e.currentTarget).get('minutes')));
              }}
            >
              <label>
                משך ההפעלה בדקות
                <input type="number" name="minutes" min="1" max="180" required defaultValue={30} />
              </label>
              <button disabled={viewOnly || !connected || !selected.online || selected.busy || operation.busy}>
                הפעלה עם טיימר
              </button>
            </form>
          )}
          {panel.kind === 'auto' && selected && (
            <AutoShutdown
              key={selected.id}
              device={selected}
              connected={connected && selected.online}
              writable={!readonly}
              operation={operation}
            />
          )}
          {panel.kind === 'schedule' && selected && (
            <Schedules
              key={selected.id}
              device={selected}
              connected={connected}
              writable={!readonly}
              operation={operation}
            />
          )}
          {panel.kind === 'calendar' && (
            <Calendar devices={devices} connected={connected} open={id => openPanel({ kind: 'schedule', id })} />
          )}
          {panel.kind === 'history' && <History />}
          {panel.kind === 'diagnostics' && <Diagnostics />}
          {panel.kind === 'alerts' && (
            <ul className="schedule-list">
              {alerts.length ? (
                alerts.map(event => (
                  <li key={event.id}>
                    <div>
                      {event.name} · {labels[event.action] ?? event.action}
                      <small>
                        {dateTime.format(event.at * 1000)} · {resultText(event)}
                      </small>
                    </div>
                    <div className="schedule-actions">
                      {['off', 'on', 'timer'].includes(event.action) && (
                        <button disabled={!connected || operation.busy} onClick={() => refresh(event.device_id)}>
                          בדוק מצב
                        </button>
                      )}
                      <button
                        disabled={!connected || readonly || operation.busy}
                        onClick={() => {
                          if (confirm('לסגור את ההתראה לאחר בדיקת המכשיר?'))
                            void operation.perform(
                              () => api(`alerts/${event.id}`, result, 'PATCH', {}),
                              'ההתראה נסגרה',
                            );
                        }}
                      >
                        סגירה לאחר בדיקה
                      </button>
                    </div>
                  </li>
                ))
              ) : (
                <li>אין התראות פתוחות.</li>
              )}
            </ul>
          )}
          {panel.kind === 'backup' && (
            <>
              <p>גיבוי שמות, חדרים, מועדפים ותצוגה. התזמונים נשמרים במכשירים.</p>
              <button
                disabled={operation.busy}
                onClick={() =>
                  void operation.perform(async () =>
                    downloadJson('switcher-backup.json', {
                      ...(await api('backup', jsonObject)),
                      display: { filter, theme },
                    }),
                  )
                }
              >
                הורדת גיבוי
              </button>
              <form
                className="fields"
                onSubmit={e => {
                  e.preventDefault();
                  const file = new FormData(e.currentTarget).get('file');
                  if (!(file instanceof File) || file.size > 32000 || file.size === 0) {
                    operation.setNotice('בחרו קובץ גיבוי JSON תקין.', true);
                    return;
                  }
                  if (!confirm('לשחזר שמות, חדרים, מועדפים והעדפות תצוגה?')) return;
                  void operation.perform(
                    async () => {
                      const backup: unknown = JSON.parse(await file.text());
                      if (!object(backup)) throw new Error('קובץ הגיבוי אינו תקין.');
                      const reply = await api('backup', jsonObject, 'PUT', {
                        version: backup.version,
                        devices: backup.devices,
                      });
                      if (object(backup.display)) {
                        if (backup.display.theme === 'light' || backup.display.theme === 'dark')
                          setTheme(backup.display.theme);
                        if (filterOk(backup.display.filter)) setFilter(backup.display.filter);
                      }
                      return reply;
                    },
                    ({ restored }) =>
                      num(restored) ? 'שוחזרו העדפות עבור ' + restored + ' מכשירים מוכרים.' : 'השחזור הסתיים.',
                  );
                }}
              >
                <label>
                  בחירת קובץ גיבוי
                  <input type="file" name="file" accept=".json,application/json" required />
                </label>
                <button disabled={!connected || operation.busy}>שחזור העדפות</button>
              </form>
            </>
          )}
        </DeviceDialog>
      )}
      <NoticeStack dialog={Boolean(panel)}>
        <FloatingNotice
          kind="warning"
          message={feed.freshness === 'stale' || feed.freshness === 'unavailable' ? freshnessLabel(feed) : undefined}
        />
        <FloatingNotice kind="warning" message={feed.value?.storage_error ? 'נרשמה תקלה באחסון המקומי.' : undefined} />
        <FloatingNotice
          message={operation.notice}
          kind={operation.important ? 'warning' : 'success'}
          onDismiss={() => operation.setNotice('')}
        />
      </NoticeStack>
    </>
  );
}

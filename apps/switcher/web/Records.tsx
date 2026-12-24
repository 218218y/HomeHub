import { useEffect, useState } from 'react';
import { downloadJson, jsonObject, object } from '../../../shared/ui/react/device-client.ts';
import { api, dateTime, history, labels, results, type ActionEvent } from './contracts.ts';

export function History() {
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

export function Diagnostics() {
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

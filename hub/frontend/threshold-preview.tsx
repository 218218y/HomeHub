import { useState } from 'react';
import { readJson } from '../../shared/ui/bounded-json.js';
import { record, list, displayTime } from './schedule-catalog.mts';
import { crossings } from './threshold.mts';

export function ThresholdPreview({ gateway }: { gateway: boolean }) {
  const [results, setResults] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  async function read(id = 'devices') {
    const path = gateway
      ? '/apps/aircare/api/devices' + (id === 'devices' ? '' : '/' + id + '/history')
      : '/api/v1/shortcuts/aircare/@schedules/' + id;
    const signal = AbortSignal.timeout(10000);
    const reply = await fetch(path, {
      signal,
      cache: 'no-store',
      redirect: 'error',
      headers: gateway ? { 'x-aircare-client': 'web' } : { 'x-homehub-client': 'shortcut' },
    });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw Error();
    }
    return readJson(reply, signal, 1024 * 1024);
  }
  async function preview(form: HTMLFormElement) {
    const input = new FormData(form);
    const high = Number(input.get('high')),
      reset = Number(input.get('reset')),
      duration = Number(input.get('duration'));
    if (high <= reset) {
      setResults(['סף החזרה צריך להיות נמוך מסף ההפעלה.']);
      return;
    }
    setBusy(true);
    try {
      const devices = list(record(await read()).devices);
      const rows: string[] = [];
      for (const d of devices) {
        if (typeof d.id !== 'string' || !/^[a-f0-9]{8}$/.test(d.id) || typeof d.name !== 'string') continue;
        try {
          const { events, stale, count } = crossings(await read(d.id), high, reset, duration, Date.now() / 1000);
          rows.push(
            d.name +
              ' · ' +
              (count
                ? events.length +
                  ' חציות מתוך ' +
                  count +
                  ' מדידות' +
                  (events.length ? ' · אחרונה ' + displayTime(events.at(-1)! * 1000) : '') +
                  (stale ? ' · הדגימה האחרונה אינה עדכנית' : '')
                : 'אין מדידות'),
          );
        } catch {
          rows.push(d.name + ' · היסטוריית המדידות אינה זמינה');
        }
      }
      setResults(rows.length ? rows : ['לא נמצאו מטהרים זמינים']);
    } catch {
      setResults(['לא התקבלו נתוני מטהרים.']);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="threshold-preview">
      <summary>בדיקת תנאי לפי מדידות מהבית</summary>
      <small>
        הדמיה בלבד על היסטוריית חלקיקים עדינים (PM2.5). אחרי חצייה נדרשת ירידה לסף החזרה לפני זיהוי נוסף. אין הפעלת
        מכשירים.
      </small>
      <form
        onChange={() => setResults([])}
        onSubmit={e => {
          e.preventDefault();
          void preview(e.currentTarget);
        }}
      >
        <fieldset disabled={busy}>
          <label>
            סף הפעלה
            <input required name="high" type="number" min={1} max={1000} defaultValue={35} />
          </label>
          <label>
            משך בדקות
            <input required name="duration" type="number" min={1} max={60} defaultValue={5} />
          </label>
          <label>
            סף חזרה
            <input required name="reset" type="number" min={0} max={999} defaultValue={25} />
          </label>
          <button type="submit">{busy ? 'בודק…' : 'בדיקה על מדידות קודמות'}</button>
        </fieldset>
      </form>
      <div role="status">
        {results.map((text, i) => (
          <small key={i}>{text}</small>
        ))}
      </div>
    </details>
  );
}

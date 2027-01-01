import { useEffect, useState } from 'react';
import { DeviceDialog } from '../../../shared/ui/react/device-ui.tsx';
import { decode, num, object } from '../../../shared/ui/react/device-client.ts';
import { api, type Device } from './contracts.ts';
import { heading } from './format.ts';
import { lengthText } from '../../../shared/ui/react/length-text.ts';
import { LoadSettings } from './LoadAlert.tsx';
import { wattsText } from './words.ts';

const periods = { day: '24 שעות', week: '7 ימים', month: '30 יום', custom: 'תאריכים' } as const;
type Period = keyof typeof periods;
const first: Period = 'month';
type Bar = { at: number; end?: number; kwh: number | null; seconds: number; peak: number | null };
type Report = {
  until: number;
  interval: number;
  series: Bar[];
  cost?: number;
  rate?: number;
  today?: string;
  earliest?: string;
  measuredUntil?: number;
};
function report(value: unknown, period: Period): Report {
  const count = period === 'day' ? 24 : period === 'week' ? 7 : period === 'month' ? 30 : undefined;
  const step = period === 'day' ? 3600 : 86400;
  if (!object(value) || !num(value.until) || !Array.isArray(value.series)) throw new Error('Invalid energy report');
  const { series, until } = value;
  return decode(
    value,
    until > 0 &&
      until < 8640000000000 &&
      value.interval === step &&
      series.length > 0 &&
      series.length <= 366 &&
      (!count || series.length === count) &&
      (value.rate === undefined || (num(value.rate) && value.rate > 0)) &&
      (value.cost === undefined || (num(value.cost) && value.cost >= 0)) &&
      (value.measuredUntil === undefined || (num(value.measuredUntil) && value.measuredUntil <= until)) &&
      [value.today, value.earliest].every(
        v => v === undefined || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)),
      ) &&
      series.every((bar: unknown, i: number) => {
        if (!object(bar) || !num(bar.at) || !num(bar.seconds)) return false;
        const end = bar.end ?? bar.at + step;
        if (!num(end) || end !== (series[i + 1]?.at ?? until)) return false;
        const span = end - bar.at;
        return (
          (count ? span === step : [82800, 86400, 90000].includes(span)) &&
          bar.seconds >= 0 &&
          bar.seconds <= span &&
          (bar.seconds === 0
            ? bar.kwh === null && bar.peak === null
            : num(bar.kwh) && bar.kwh >= 0 && num(bar.peak) && bar.peak >= 0)
        );
      }),
  );
}
const amount = (energy: number) =>
  energy > 0 && energy < 0.0005 ? 'פחות מ־0.001' : energy.toLocaleString('he-IL', { maximumFractionDigits: 3 });
const stamp = (at: number) =>
  new Date(at * 1000).toLocaleString('he-IL', {
    year: '2-digit',
    day: 'numeric',
    month: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jerusalem',
  });
function duration(seconds: number) {
  return seconds < 60 ? 'פחות מדקה' : lengthText(Math.floor(seconds / 60));
}

export function Energy({ device, close }: { device: Device; close: () => void }) {
  const [period, setPeriod] = useState<Period>(first);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [request, setRequest] = useState<{ period: Period; query: string }>({ period: first, query: first });
  const [data, setData] = useState<Report>();
  const [error, setError] = useState(false);
  const [pending, setPending] = useState(true);
  useEffect(() => {
    const stop = new AbortController();
    void api(
      'devices/' + device.id + '/energy?period=' + request.query,
      v => report(v, request.period),
      'GET',
      undefined,
      stop.signal,
    ).then(
      result => {
        if (!stop.signal.aborted) {
          setData(result);
          setPending(false);
        }
      },
      () => {
        if (!stop.signal.aborted) {
          setError(true);
          setPending(false);
        }
      },
    );
    return () => stop.abort();
  }, [device.id, request]);
  function load(p: Period) {
    setError(false);
    setPending(true);
    setRequest({ period: p, query: p === 'custom' ? 'custom&start=' + start + '&end=' + end : p });
  }
  const today = data?.today ?? new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' });
  const invalid = !start || !end || start > end || end > today || (!!data?.earliest && start < data.earliest);
  return (
    <DeviceDialog title={'צריכת חשמל · ' + heading(device)} close={close}>
      <div className="energy-panel">
        <div className="choice energy-period" role="group" aria-label="טווח מדידה">
          {(Object.keys(periods) as Period[]).map(p => (
            <button
              key={p}
              type="button"
              aria-pressed={p === period}
              onClick={() => {
                setPeriod(p);
                if (p !== 'custom') load(p);
                else {
                  if (!start) setStart(today);
                  if (!end) setEnd(today);
                }
              }}
            >
              {periods[p]}
            </button>
          ))}
        </div>
        {period === 'custom' && (
          <form
            className="energy-dates"
            onSubmit={e => {
              e.preventDefault();
              if (!invalid) load('custom');
            }}
          >
            <label>
              מתאריך
              <input
                type="date"
                required
                min={data?.earliest}
                max={today}
                value={start}
                onChange={e => setStart(e.target.value)}
              />
            </label>
            <label>
              עד תאריך
              <input
                type="date"
                required
                min={start || data?.earliest}
                max={today}
                value={end}
                onChange={e => setEnd(e.target.value)}
              />
            </label>
            <button disabled={invalid || pending}>הצגה</button>
            {invalid && <small role="alert">בחרו תאריכים לפי הסדר, בשנה האחרונה ועד היום.</small>}
          </form>
        )}
        <div className="energy-loading" role="status">
          {pending ? (
            'מעדכן מדידות…'
          ) : error ? (
            <span>
              {data ? 'הטעינה נכשלה. מוצג הדוח הקודם.' : 'הטעינה נכשלה.'}{' '}
              <button
                onClick={() => {
                  setPending(true);
                  setError(false);
                  setRequest({ ...request });
                }}
              >
                ניסיון חוזר
              </button>
            </span>
          ) : data ? (
            <bdi>
              {stamp(data.series[0]!.at)} – {stamp(data.measuredUntil ?? data.until)}
            </bdi>
          ) : null}
        </div>
        <LoadSettings key={'load' + device.id} device={device} />
        <MonthBudget key={device.id} id={device.id} today={today} />
        <div className="energy-results" aria-busy={pending}>
          {data && <Estimate data={data} />}
        </div>
      </div>
    </DeviceDialog>
  );
}

function Estimate({ data }: { data: Report }) {
  const { series, interval, until } = data;
  const seconds = series.reduce((sum, b) => sum + b.seconds, 0);

  const total = series.reduce((sum, b) => sum + (b.kwh ?? 0), 0);
  const peak = Math.max(...series.map(b => b.peak ?? 0));
  const max = Math.max(...series.map(b => b.kwh ?? 0), 0.000001);
  const coverage = Math.min(100, (100 * seconds) / Math.max(1, (data.measuredUntil ?? until) - series[0]!.at));
  return (
    <>
      <div className="energy-summary">
        <div>
          צריכה משוערת<strong>{seconds ? amount(total) + ' קוט״ש' : '—'}</strong>
        </div>
        <div>
          הספק שיא שנמדד
          <strong>
            <bdi>{seconds ? wattsText(peak) : '—'}</bdi>
          </strong>
        </div>
      </div>
      <Tariff kwh={seconds ? total : null} data={data} />
      <p>
        {seconds
          ? 'נמדדו ' +
            duration(seconds) +
            ' מתוך התקופה · ' +
            (coverage < 1 ? 'פחות מ־1' : Math.floor(coverage)) +
            '% כיסוי'
          : 'אין מדידות בטווח הנבחר'}
      </p>
      <div className="energy-chart" data-dense={series.length > 45} dir="ltr" aria-hidden="true">
        {series.map(b => (
          <div
            key={b.at}
            data-missing={b.kwh === null}
            title={stamp(b.at) + ' · ' + (b.kwh === null ? 'אין נתונים' : amount(b.kwh) + ' קוט״ש')}
          >
            {b.kwh !== null && <span style={{ height: (100 * b.kwh) / max + '%' }} />}
          </div>
        ))}
      </div>
      <div className="energy-range" dir="ltr">
        <span>{stamp(series[0]!.at)}</span>
        <span>{stamp(data.measuredUntil ?? until)}</span>
      </div>
      <p>האומדן מבוסס על דיווחי ההספק שהתקבלו במחשב זה. פסים מקווקווים מציינים פרקי זמן ללא מדידות.</p>
      <details className="energy-details">
        <summary>{interval === 3600 ? 'פירוט לפי שעה' : 'פירוט לפי ימים'}</summary>
        <table>
          <thead>
            <tr>
              <th>תחילת פרק</th>
              <th>קוט״ש</th>
              <th>זמן שנמדד</th>
            </tr>
          </thead>
          <tbody>
            {series.map(b => (
              <tr key={b.at}>
                <td>
                  <bdi>{stamp(b.at)}</bdi>
                </td>
                <td>{b.kwh === null ? '—' : amount(b.kwh)}</td>
                <td>{b.seconds ? duration(b.seconds) : 'אין נתונים'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}

function Tariff({ kwh, data }: { kwh: number | null; data: Report }) {
  const key = 'homehub.switcher.tariff.ils';
  const checkKey = key + '.checked';
  function read(k: string) {
    try {
      return localStorage.getItem(k) ?? '';
    } catch {
      return '';
    }
  }
  const [text, setText] = useState(() => read(key));
  const [custom, setCustom] = useState(() => !!read(key));
  const [checked, setChecked] = useState(() => Number(read(checkKey)) || Date.UTC(2026, 11, 31));
  const rate = custom ? Number(text.replace(',', '.')) : data.rate;
  const valid = rate !== undefined && rate > 0 && (!custom || /^[0-9]{1,3}([.,][0-9]{1,6})?$/.test(text));
  const total = kwh === null || !valid ? undefined : custom ? rate * kwh : data.cost;
  function save(k: string, v: string) {
    try {
      if (v) localStorage.setItem(k, v);
      else localStorage.removeItem(k);
    } catch {
      /* Private browser */
    }
  }
  return (
    <div className="energy-cost">
      <div>
        <strong>{custom ? 'תעריף אישי' : 'תעריף ביתי כולל מע״מ'}</strong>
        {custom ? (
          <input
            aria-label="תעריף לקוט״ש בשקלים"
            dir="ltr"
            inputMode="decimal"
            value={text}
            maxLength={10}
            placeholder="₪ לקוט״ש"
            aria-invalid={!valid}
            onChange={e => {
              const v = e.target.value.trim();
              setText(v);
              if (/^[0-9]{1,3}([.,][0-9]{1,6})?$/.test(v) && Number(v.replace(',', '.')) > 0) save(key, v);
            }}
          />
        ) : (
          <span>{rate ? rate.toFixed(4) + ' ₪ לקוט״ש כיום' : 'אין תעריף מדווח'}</span>
        )}
      </div>
      <output>
        עלות משוערת
        <strong>
          <bdi>{total === undefined ? '—' : total.toLocaleString('he-IL', { style: 'currency', currency: 'ILS' })}</bdi>
        </strong>
      </output>
      <button
        type="button"
        onClick={() => {
          if (custom) {
            save(key, '');
            setText('');
          } else setText(data.rate?.toFixed(4) ?? '');
          setCustom(!custom);
        }}
      >
        {custom ? 'חזרה לתעריף הביתי' : 'מחיר אישי'}
      </button>
      <small>
        {custom
          ? valid
            ? 'מחיר אחיד לכל הטווח שנמדד'
            : 'הזינו מחיר חיובי לקוט״ש בשקלים'
          : 'לפי התעריף בזמן המדידה, ללא חיובים קבועים'}
      </small>
      {Date.now() - checked >= 365 * 86400000 && (
        <small>
          כדאי לבדוק אם המחיר השתנה בחשבון החשמל.{' '}
          <button
            onClick={() => {
              const t = Date.now();
              save(checkKey, String(t));
              setChecked(t);
            }}
          >
            בדקתי
          </button>
        </small>
      )}
    </div>
  );
}

function MonthBudget({ id, today }: { id: string; today: string }) {
  const key = 'homehub.switcher.monthKwh.' + id;
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(key) ?? '';
    } catch {
      return '';
    }
  });
  const [failed, setFailed] = useState(false);
  const [data, setData] = useState<Report | null>();
  const [refresh, setRefresh] = useState(0);
  const limit = Number(text.replace(',', '.'));
  const enabled = limit > 0 && limit <= 100000;
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    setData(undefined);
    const firstDay = today.slice(0, 8) + '01';
    void api(
      'devices/' + id + '/energy?period=custom&start=' + firstDay + '&end=' + today,
      v => report(v, 'custom'),
      'GET',
      undefined,
      stop.signal,
    ).then(
      v => {
        if (!stop.signal.aborted) setData(v);
      },
      () => {
        if (!stop.signal.aborted) setData(null);
      },
    );
    return () => stop.abort();
  }, [enabled, id, today, refresh]);
  const used = data?.series.reduce((sum, bar) => sum + (bar.kwh ?? 0), 0) ?? 0;
  const seconds = data?.series.reduce((sum, bar) => sum + bar.seconds, 0) ?? 0;
  const coverage = data
    ? Math.min(100, Math.floor((seconds * 100) / Math.max(1, (data.measuredUntil ?? data.until) - data.series[0]!.at)))
    : 0;
  return (
    <details className="energy-budget">
      <summary>יעד צריכה חודשי {enabled && seconds > 0 && used >= limit ? ' · הגעתם ליעד' : ''}</summary>
      <label>
        יעד בקוט״ש לשקע הזה
        <input
          type="text"
          inputMode="decimal"
          dir="ltr"
          placeholder="ללא יעד"
          value={text}
          onChange={e => {
            const next = e.target.value;
            if (!/^\d{0,6}([.,]\d{0,3})?$/.test(next)) return;
            setText(next);
            try {
              if (!next) localStorage.removeItem(key);
              else if (Number(next.replace(',', '.')) > 0 && Number(next.replace(',', '.')) <= 100000)
                localStorage.setItem(key, next);
              setFailed(false);
            } catch {
              setFailed(true);
            }
          }}
        />
      </label>
      {failed && <small>השמירה בדפדפן לא הצליחה</small>}
      {text && !enabled && <small>הזינו יעד חיובי עד 100,000 או רוקנו את השדה לביטול</small>}
      {enabled &&
        (data === null ? (
          <button onClick={() => setRefresh(n => n + 1)}>טעינת החודש נכשלה · ניסיון חוזר</button>
        ) : !data ? (
          <p>קורא נתונים…</p>
        ) : !seconds ? (
          <p>אין עדיין מדידות החודש</p>
        ) : (
          <>
            <progress value={Math.min(used, limit)} max={limit} aria-label="צריכה מתוך היעד החודשי" />
            <p role="status">
              {amount(used)} מתוך {limit} קוט״ש · כיסוי מדידה {coverage}%
            </p>
          </>
        ))}
      <p>אומדן מתחילת החודש במחשב הזה. היעד נשמר בדפדפן ואינו מכבה את השקע.</p>
    </details>
  );
}

import { useEffect, useState } from 'react';
import { DeviceDialog } from '../../../shared/ui/react/device-ui.tsx';
import { decode, num, object } from '../../../shared/ui/react/device-client.ts';
import { api, type Device } from './contracts.ts';
import { heading } from './format.ts';
import { lengthText } from '../../../shared/ui/react/length-text.ts';
import { wattsText } from './words.ts';

type Period = 'day' | 'week';
type Bar = { at: number; kwh: number | null; seconds: number; peak: number | null };
type Report = { until: number; interval: number; series: Bar[] };

function report(value: unknown, period: Period): Report {
  const step = period === 'day' ? 3600 : 86400;
  const count = period === 'day' ? 24 : 7;
  return decode(
    value,
    object(value) &&
      num(value.until) &&
      value.until > 0 &&
      value.until < 8640000000000 &&
      value.interval === step &&
      Array.isArray(value.series) &&
      value.series.length === count &&
      value.series.every(
        (bar: unknown, i: number) =>
          object(bar) &&
          bar.at === Number(value.until) - (count - i) * step &&
          num(bar.seconds) &&
          bar.seconds >= 0 &&
          bar.seconds <= step &&
          (bar.seconds === 0
            ? bar.kwh === null && bar.peak === null
            : num(bar.kwh) && bar.kwh >= 0 && num(bar.peak) && bar.peak >= 0),
      ),
  );
}

const amount = (energy: number) =>
  energy > 0 && energy < 0.0005 ? 'פחות מ־0.001' : energy.toLocaleString('he-IL', { maximumFractionDigits: 3 });
const stamp = (at: number) =>
  new Date(at * 1000).toLocaleString('he-IL', {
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
  const [period, setPeriod] = useState<Period>('day');
  const [data, setData] = useState<Report>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    void api('devices/' + device.id + '/energy?period=' + period, value => report(value, period)).then(
      result => {
        if (current) setData(result);
      },
      () => {
        if (current) setError(true);
      },
    );
    return () => {
      current = false;
    };
  }, [device.id, period, refresh]);
  function load(requested: Period) {
    setData(undefined);
    setError(false);
    setPeriod(requested);
    setRefresh(n => n + 1);
  }
  return (
    <DeviceDialog title={'צריכת חשמל · ' + heading(device)} close={close}>
      <div className="energy-panel">
        <div className="energy-period" role="group" aria-label="טווח מדידה">
          <button type="button" aria-pressed={period === 'day'} onClick={() => load('day')}>
            24 שעות
          </button>
          <button type="button" aria-pressed={period === 'week'} onClick={() => load('week')}>
            7 ימים
          </button>
        </div>
        {data ? (
          <Estimate data={data} />
        ) : error ? (
          <p role="alert">
            לא ניתן לקרוא את היסטוריית הצריכה. <button onClick={() => load(period)}>ניסיון חוזר</button>
          </p>
        ) : (
          <p role="status">טוען מדידות…</p>
        )}
      </div>
    </DeviceDialog>
  );
}

function Estimate({ data: { series, interval, until } }: { data: Report }) {
  const seconds = series.reduce((sum, b) => sum + b.seconds, 0);
  if (!seconds) return <p role="status">טרם נאספו מדידות רצופות. הנתונים יופיעו אחרי דקה מלאה עם דיווחים מהשקע.</p>;
  const total = series.reduce((sum, b) => sum + (b.kwh ?? 0), 0);
  const peak = Math.max(...series.map(b => b.peak ?? 0));
  const max = Math.max(...series.map(b => b.kwh ?? 0), 0.000001);
  const coverage = Math.min(100, (100 * seconds) / (interval * series.length));
  return (
    <>
      <div className="energy-summary">
        <div>
          צריכה משוערת<strong>{amount(total)} קוט״ש</strong>
        </div>
        <div>
          הספק שיא שנמדד
          <strong>
            <bdi>{wattsText(peak)}</bdi>
          </strong>
        </div>
      </div>
      <Tariff kwh={total} />
      <p>
        נמדדו {duration(seconds)} מתוך התקופה · {coverage < 1 ? 'פחות מ־1' : Math.floor(coverage)}% כיסוי
      </p>
      <div className="energy-chart" dir="ltr" aria-hidden="true">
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
        <span>{stamp(until - interval * series.length)}</span>
        <span>{stamp(until)}</span>
      </div>
      <p>האומדן מבוסס על דיווחי ההספק שהתקבלו במחשב זה. פסים מקווקווים מציינים פרקי זמן ללא מדידות.</p>
      <details>
        <summary>{interval === 3600 ? 'פירוט לפי שעה' : 'פירוט לפי יממות'}</summary>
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

function Tariff({ kwh }: { kwh: number }) {
  const key = 'homehub.switcher.tariff.ils';
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(key) ?? '';
    } catch {
      return '';
    }
  });
  const rate = Number(text.replace(',', '.'));
  const valid = /^[0-9]{1,3}([.,][0-9]{1,6})?$/.test(text) && rate > 0;
  useEffect(() => {
    try {
      if (valid) localStorage.setItem(key, text);
      else if (!text) localStorage.removeItem(key);
    } catch {
      /* Storage may be unavailable. */
    }
  }, [valid, text]);
  return (
    <div className="energy-cost">
      <label>
        תעריף לקוט״ש (₪)
        <input
          dir="ltr"
          inputMode="decimal"
          value={text}
          placeholder="לפי החשבון"
          maxLength={10}
          aria-invalid={!!text && !valid}
          onChange={e => setText(e.target.value.trim())}
        />
      </label>
      <output>
        {valid ? (
          <>
            עלות משוערת לזמן שנמדד{' '}
            <strong>
              <bdi>{(rate * kwh).toLocaleString('he-IL', { style: 'currency', currency: 'ILS' })}</bdi>
            </strong>
          </>
        ) : text ? (
          'הזינו מחיר חיובי בשקלים'
        ) : (
          'הזינו תעריף כדי לאמוד את העלות'
        )}
      </output>
    </div>
  );
}

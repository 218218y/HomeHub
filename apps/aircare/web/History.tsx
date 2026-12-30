import { useCallback, useState } from 'react';
import type { PointerEvent } from 'react';
import { airQuality } from '../../../shared/ui/react/air-quality.mts';
import { array, decode, num, object } from '../../../shared/ui/react/device-client.ts';
import { freshnessLabel } from '../../../shared/ui/react/device-ui.tsx';
import { clockTime, nearTime } from '../../../shared/ui/react/near-time.ts';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { limits } from './Air.tsx';
import { api } from './contracts.ts';

type Sample = { time: number; pm25: number };
const reading = (value: unknown): value is Sample =>
  object(value) && num(value.time) && num(value.pm25) && value.pm25 >= 0;
const history = (value: unknown) =>
  decode<{ samples: Sample[] }>(value, object(value) && array(value.samples, reading));

/**
 * The readings as lines. A pause in them is a gap, never a line. A long day is drawn from the mean of
 * every few minutes, because a reading each minute is a thick band and not a line.
 */
function linesOf(samples: Sample[], step: number) {
  const lines: Sample[][] = [];
  let previous = -Infinity;
  for (const sample of samples) {
    if (sample.time - previous > 150) lines.push([]);
    lines.at(-1)!.push(sample);
    previous = sample.time;
  }
  return lines.map(line => {
    const means: Sample[] = [];
    for (let from = 0, to = 0; from < line.length; from = to) {
      while (to < line.length && (to === from || line[to]!.time - line[from]!.time < step)) to++;
      const part = line.slice(from, to);
      const mean = (key: keyof Sample) => part.reduce((sum, sample) => sum + sample[key], 0) / part.length;
      means.push({ time: mean('time'), pm25: mean('pm25') });
    }
    return means;
  });
}

const dayMark = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'numeric' });

function Graph({ samples, week }: { samples: Sample[]; week: boolean }) {
  const [pointed, setPointed] = useState<Sample>();
  const first = samples[0]!;
  const last = samples.at(-1)!;
  const span = Math.max(1, last.time - first.time);
  const top = Math.max(60, 1.1 * Math.max(...samples.map(sample => sample.pm25)));
  const x = ({ time }: Sample) => (100 * (time - first.time)) / span;
  const y = (pm25: number) => 100 - (100 * pm25) / top;
  const at = (sample: Sample) => `${x(sample).toFixed(2)} ${y(sample.pm25).toFixed(2)}`;
  function point(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const time = first.time + (span * (event.clientX - box.left)) / box.width;
    const nearest = samples.reduce((near, item) =>
      Math.abs(item.time - time) < Math.abs(near.time - time) ? item : near,
    );
    setPointed(Math.abs(nearest.time - time) <= Math.max(75, span / box.width / 2) ? nearest : undefined);
  }
  const axis = week ? (time: number) => dayMark.format(time) : clockTime;
  return (
    <>
      <div className="chart" onPointerMove={point} onPointerDown={point} onPointerLeave={() => setPointed(undefined)}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="היסטוריית ריכוז חלקיקי PM2.5">
          <defs>
            <linearGradient id="air-tones" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="100" y2="0">
              {(['good', 'moderate', 'poor'] as const).flatMap((band, index) => [
                <stop key={band} offset={Math.min(1, limits[index]! / top)} data-band={band} />,
                <stop key={band + '-end'} offset={Math.min(1, limits[index + 1]! / top)} data-band={band} />,
              ])}
            </linearGradient>
          </defs>
          {linesOf(samples, span / 220).map(line =>
            line.length > 1 ? (
              <g key={line[0]!.time}>
                <path
                  className="chart-area"
                  d={`M${x(line[0]!)} 100L${line.map(at).join('L')}L${x(line.at(-1)!)} 100Z`}
                />
                <path className="chart-line" d={'M' + line.map(at).join('L')} />
              </g>
            ) : (
              <path className="chart-line" key={line[0]!.time} d={`M${at(line[0]!)}h.01`} />
            ),
          )}
        </svg>
        {[limits[1], limits[2]].map(limit => (
          <span key={limit} className="chart-limit" style={{ top: `${y(limit)}%` }}>
            <b>{limit}</b>
          </span>
        ))}
        {pointed && (
          <span
            className="chart-point"
            data-band={airQuality(pointed.pm25)}
            data-side={x(pointed) > 50 ? 'before' : 'after'}
            style={{ left: `${x(pointed)}%`, top: `${y(pointed.pm25)}%` }}
          >
            <output dir="auto">
              {week ? nearTime(pointed.time * 1000) : clockTime(pointed.time * 1000)} · <b>{pointed.pm25}</b>
            </output>
          </span>
        )}
      </div>
      <div className="chart-times" dir="ltr">
        {[0, 0.25, 0.5, 0.75, 1].map(part => (
          <span key={part}>{axis((first.time + part * span) * 1000)}</span>
        ))}
      </div>
    </>
  );
}

export function History({ id }: { id: string }) {
  const [period, setPeriod] = useState<'day' | 'week'>('day');
  const read = useCallback(
    (signal: AbortSignal) => api('/devices/' + id + '/history?period=' + period, history, 'GET', undefined, signal),
    [id, period],
  );
  const graph = usePolling(read, 30000, 4500, id + ':' + period);
  const samples = graph.value?.samples ?? [];
  const enough = samples.length > 1;
  return (
    <section className="panel history" aria-label="היסטוריית איכות האוויר">
      <header>
        <h3>איכות האוויר לאורך זמן</h3>
        <div className="history-period" role="group" aria-label="טווח ההיסטוריה">
          <button type="button" aria-pressed={period === 'day'} onClick={() => setPeriod('day')}>
            יממה
          </button>
          <button type="button" aria-pressed={period === 'week'} onClick={() => setPeriod('week')}>
            שבוע
          </button>
        </div>
        {graph.freshness === 'stale' && <span className="connection">מידע ישן</span>}
        {enough && (
          <dl>
            <div>
              <dt>ממוצע</dt>
              <dd>{Math.round(samples.reduce((sum, sample) => sum + sample.pm25, 0) / samples.length)}</dd>
            </div>
            <div>
              <dt>שיא</dt>
              <dd>{Math.max(...samples.map(sample => sample.pm25))}</dd>
            </div>
          </dl>
        )}
      </header>
      {enough ? (
        <Graph key={period} samples={samples} week={period === 'week'} />
      ) : (
        <p className="empty">{graph.value ? 'הגרף יתעדכן לאחר שיצטברו מדידות.' : freshnessLabel(graph)}</p>
      )}
    </section>
  );
}

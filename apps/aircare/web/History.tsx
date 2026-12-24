import { useCallback } from 'react';
import { array, decode, num, object } from '../../../shared/ui/react/device-client.ts';
import { freshnessLabel } from '../../../shared/ui/react/device-ui.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { api } from './contracts.ts';

type Sample = { time: number; pm25: number };
const reading = (value: unknown): value is Sample =>
  object(value) && num(value.time) && num(value.pm25) && value.pm25 >= 0;
const history = (value: unknown) =>
  decode<{ samples: Sample[] }>(value, object(value) && array(value.samples, reading));
const time = new Intl.DateTimeFormat('he-IL', { hour: '2-digit', minute: '2-digit' });

function Graph({ samples }: { samples: Sample[] }) {
  if (samples.length < 2) return <p className="empty-chart">הגרף יתעדכן לאחר שיצטברו מדידות.</p>;
  const first = samples[0]!;
  const last = samples.at(-1)!;
  const span = Math.max(1, last.time - first.time);
  const peak = Math.max(40, ...samples.map(point => point.pm25));
  const paths: string[][] = [[]];
  let previous = first.time;
  for (const point of samples) {
    if (point.time - previous > 150) paths.push([]);
    paths.at(-1)!.push(`${10 + (300 * (point.time - first.time)) / span},${90 - (77 * point.pm25) / peak}`);
    previous = point.time;
  }
  return (
    <>
      <svg className="chart" viewBox="0 0 320 100" role="img" aria-label="היסטוריית ריכוז חלקיקי PM2.5">
        <path className="chart-grid" d="M10 20h300M10 45h300M10 70h300M10 90h300" />
        {paths.map((points, i) =>
          points.length > 1 ? (
            <polyline key={i} points={points.join(' ')} />
          ) : (
            <circle key={i} cx={points[0]?.split(',')[0]} cy={points[0]?.split(',')[1]} r="2" />
          ),
        )}
      </svg>
      <div className="chart-times" dir="ltr">
        <span>{time.format(first.time * 1000)}</span>
        <span>{time.format(last.time * 1000)}</span>
      </div>
    </>
  );
}

export function History({ id }: { id: string }) {
  const read = useCallback(
    (signal: AbortSignal) => api('/devices/' + id + '/history', history, 'GET', undefined, signal),
    [id],
  );
  const graph = usePolling(read, 30000, 4500, id);
  return (
    <section className="panel history">
      <div className="section-head">
        <h2>איכות האוויר היום</h2>
        <span className="muted">
          {graph.freshness === 'stale'
            ? 'מידע ישן'
            : graph.freshness === 'refreshing'
              ? freshnessLabel(graph)
              : '24 שעות אחרונות'}
        </span>
      </div>
      {graph.value ? <Graph samples={graph.value.samples} /> : <p className="empty-chart">{freshnessLabel(graph)}</p>}
    </section>
  );
}

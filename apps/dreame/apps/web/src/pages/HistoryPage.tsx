import { useCallback, useEffect, useState } from 'react';
import { Clock3, ListChecks, ScanLine } from 'lucide-react';
import type { CleaningTotals, History } from '../../../../packages/api-contracts';
import { decodeCleaningTotals, decodeHistory, decodeHistoryMap } from '../../../../packages/api-contracts/decode';
import type { Language, TextKey } from '../../../../packages/i18n';
import { read } from '../api';
import { demoHistory, demoHistoryMaps } from '../demo';
import { LazySection, lazyComponent } from '../LazySection';
import { dateTimeFormat } from '../robot/timeFormats';
import type { Dashboard } from '../robot/useDashboard';

const CleaningHistory = lazyComponent(async () => (await import('../CleaningHistory')).CleaningHistory);
const loadDemoHistoryMap = async (id: string) => demoHistoryMaps[id as keyof typeof demoHistoryMaps] ?? null;

function LifetimeTotals({ totals, lang, t }: { totals: CleaningTotals; lang: Language; t: (key: TextKey) => string }) {
  const number = new Intl.NumberFormat(lang);
  const hours = totals.minutes === undefined ? undefined : Math.round(totals.minutes / 60);
  const rows = [
    { label: 'lifetimeJobs', value: totals.jobs, Icon: ListChecks },
    { label: 'lifetimeArea', value: totals.area, unit: 'sqm', Icon: ScanLine },
    { label: 'lifetimeTime', value: hours, unit: 'dryingHours', Icon: Clock3 },
  ] as const;
  if (rows.every(row => row.value === undefined)) return null;
  return (
    <section className="panel cleaning-totals" aria-label={t('lifetimeTotals')}>
      <h2>{t('lifetimeTotals')}</h2>
      <dl>
        {rows.map(row =>
          row.value === undefined ? null : (
            <div key={row.label}>
              <dt>
                <row.Icon size={17} aria-hidden="true" />
                {t(row.label)}
              </dt>
              <dd>
                <bdi>{number.format(row.value)}</bdi>
                {'unit' in row && <small>{t(row.unit)}</small>}
              </dd>
            </div>
          ),
        )}
      </dl>
    </section>
  );
}

export function HistoryPage({ dashboard }: { dashboard: Dashboard }) {
  const { t, lang, demo, deviceId, scopedPath } = dashboard;
  const [history, setHistory] = useState<{ deviceId: string; records?: History[]; failed?: boolean }>();
  const [attempt, retry] = useState(0);
  const [totals, setTotals] = useState<{ source: typeof scopedPath; values: CleaningTotals }>();
  useEffect(() => {
    if (demo || !deviceId) return;
    const controller = new AbortController();
    setHistory(undefined);
    read(scopedPath('/history'), decodeHistory, 'GET', undefined, undefined, controller.signal)
      .then(records => {
        if (!controller.signal.aborted) setHistory({ deviceId, records });
      })
      .catch(() => {
        if (!controller.signal.aborted) setHistory({ deviceId, failed: true });
      });
    read(scopedPath('/cleaning-totals'), decodeCleaningTotals, 'GET', undefined, undefined, controller.signal)
      .then(values => {
        if (!controller.signal.aborted) setTotals({ source: scopedPath, values });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [demo, deviceId, scopedPath, attempt]);
  const loadHistoryMap = useCallback(
    (id: string, signal: AbortSignal) =>
      read(scopedPath(`/history/${encodeURIComponent(id)}/map`), decodeHistoryMap, 'GET', undefined, undefined, signal),
    [scopedPath],
  );
  const own = history?.deviceId === deviceId ? history : undefined;
  const records = demo ? demoHistory : own?.records;
  return (
    <LazySection key={`history:${deviceId ?? 'none'}`} t={t}>
      {!demo && totals?.source === scopedPath && <LifetimeTotals totals={totals.values} lang={lang} t={t} />}
      <CleaningHistory
        records={records}
        demo={demo}
        waiting={!records && Boolean(deviceId)}
        dateFormat={dateTimeFormat(lang)}
        failed={!demo && own?.failed === true}
        retry={() => retry(value => value + 1)}
        load={demo ? loadDemoHistoryMap : loadHistoryMap}
        t={t}
      />
    </LazySection>
  );
}

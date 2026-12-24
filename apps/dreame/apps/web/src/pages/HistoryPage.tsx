import { useCallback, useEffect, useState } from 'react';
import type { History } from '../../../../packages/api-contracts';
import { decodeHistory, decodeHistoryMap } from '../../../../packages/api-contracts/decode';
import { read } from '../api';
import { demoHistory, demoHistoryMaps } from '../demo';
import { LazySection, lazyComponent } from '../LazySection';
import { dateTimeFormat } from '../robot/timeFormats';
import type { Dashboard } from '../robot/useDashboard';

const CleaningHistory = lazyComponent(async () => (await import('../CleaningHistory')).CleaningHistory);
const loadDemoHistoryMap = async (id: string) => demoHistoryMaps[id as keyof typeof demoHistoryMaps] ?? null;

export function HistoryPage({ dashboard }: { dashboard: Dashboard }) {
  const { t, lang, demo, deviceId, scopedPath } = dashboard;
  const [history, setHistory] = useState<{ deviceId: string; records?: History[]; failed?: boolean }>();
  const [attempt, retry] = useState(0);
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

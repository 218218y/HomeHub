import { useEffect, useState } from 'react';
import { Clock3, Map as MapIcon, ScanLine } from 'lucide-react';
import type { History, HistoryMap } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { MapView } from './MapView';

type Props = {
  records?: History[];
  demo: boolean;
  waiting: boolean;
  failed: boolean;
  retry: () => void;
  dateFormat: Intl.DateTimeFormat;
  load: (id: string, signal: AbortSignal) => Promise<HistoryMap | null>;
  t: (key: TextKey) => string;
};
const emptyRooms: number[] = [];
const noop = () => {};
const noEdit = async () => undefined;

export function CleaningHistory({ records, waiting, demo, failed, retry, dateFormat, load, t }: Props) {
  const [selected, setSelected] = useState<History>();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ id: string; map?: HistoryMap | null; error?: boolean }>();
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const id = selected.id;
    load(id, controller.signal)
      .then(map => {
        if (!controller.signal.aborted) setResult({ id, map });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ id, error: true });
      });
    return () => controller.abort();
  }, [selected, attempt, load]);
  const current = result?.id === selected?.id ? result : undefined;
  const details = current?.map;
  const date = (record: History) => (record.started ? dateFormat.format(record.started * 1000) : '—');
  return (
    <div className={`history-layout ${selected ? 'history-layout-selected' : ''}`}>
      <section className="panel detail history-records" aria-label={t('history')}>
        {records?.length ? (
          <div className="history-scroll">
            <table>
              <thead>
                <tr>
                  {(['date', 'area', 'time', 'completion'] as const).map(key => (
                    <th key={key}>{t(key)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {records.map(record => (
                  <tr key={record.id} data-selected={record.id === selected?.id} onClick={() => setSelected(record)}>
                    <td>
                      <button
                        type="button"
                        className="history-record-button"
                        aria-label={`${t('viewCleaning')} · ${date(record)}`}
                        aria-pressed={record.id === selected?.id}
                        onClick={() => setSelected(record)}
                      >
                        <MapIcon size={15} />
                        {date(record)}
                      </button>
                    </td>
                    <td>
                      {record.area ?? '—'} {t('sqm')}
                    </td>
                    <td>
                      {record.minutes ?? '—'} {t('mins')}
                    </td>
                    <td>{t(record.outcome as TextKey)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : failed ? (
          <>
            <p role="alert">{t('historyError')}</p>
            <button type="button" className="secondary-button" onClick={retry}>
              {t('retry')}
            </button>
          </>
        ) : (
          <p>{t(waiting ? 'loading' : 'noHistory')}</p>
        )}
      </section>
      {selected && (
        <section className="history-detail" aria-label={t('viewCleaning')}>
          <div className="panel history-summary">
            <strong>{date(selected)}</strong>
            <span>
              <ScanLine size={15} />
              {selected.area ?? '—'} {t('sqm')}
            </span>
            <span>
              <Clock3 size={15} />
              {selected.minutes ?? '—'} {t('mins')}
            </span>
            <span>{t(selected.outcome as TextKey)}</span>
          </div>
          {details ? (
            <>
              <MapView
                key={selected.id}
                map={details.map}
                live={
                  details.path
                    ? { id: details.map.id, path: details.path, coverage: details.coverage, activeRooms: [] }
                    : undefined
                }
                demo={demo}
                readOnly
                scope="all"
                rooms={emptyRooms}
                toggleRoom={noop}
                maps={[]}
                mapId={selected.id}
                setMapId={noop}
                deviceId="history"
                canEdit={false}
                canSave={false}
                saveEdit={noEdit}
                t={t}
              />
              <p className="history-legend">
                {details.path && <i />}
                {t(details.path ? 'historyPath' : 'historyNoPath')}
              </p>
            </>
          ) : (
            <div className="panel detail history-placeholder" role="status">
              <MapIcon size={26} />
              <p>{t(current?.error ? 'historyMapError' : current ? 'historyNoMap' : 'loading')}</p>
              {current?.error && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    setResult(undefined);
                    setAttempt(value => value + 1);
                  }}
                >
                  {t('retry')}
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

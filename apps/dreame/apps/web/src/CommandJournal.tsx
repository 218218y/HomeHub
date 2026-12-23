import { decodeReceiptRecord, decodeReceiptRecords } from '../../../packages/api-contracts/decode';
import { useEffect, useState } from 'react';
import type { ReceiptRecord } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { read, readReceipt, type RuntimeAddress } from './api';
import { Modal } from './Modal';

const labels: Record<string, TextKey> = {
  start: 'start',
  pause: 'pause',
  resume: 'resume',
  stop: 'cancelWork',
  dock: 'dock',
  startNativeShortcut: 'nativeTitle',
  wash: 'wash',
  dry: 'dry',
  empty: 'empty',
  stopWash: 'stopWash',
  stopDry: 'stopDry',
  drainRobotWater: 'drainRobotWater',
  cleanStation: 'cleanStation',
  rooms: 'rooms',
  zone: 'zone',
  exclusionClean: 'planTitle',
  goTo: 'goToPoint',
  mode: 'mode',
  route: 'route',
  suction: 'suction',
  water: 'water',
  wetness: 'wetness',
  cleanGenius: 'cleanGenius',
  cleanGeniusMode: 'cleanGenius',
  setting: 'deviceSettings',
  resetConsumable: 'resetCounter',
  editMap: 'saveEdit',
  scheduleAdd: 'scheduleNew',
  scheduleToggle: 'schedules',
  scheduleEditTiming: 'scheduleEditTiming',
  scheduleEditRooms: 'scheduleEditRooms',
  scheduleDelete: 'scheduleDelete',
};

function statusLabel(status: ReceiptRecord['status']): TextKey {
  if (status === 'unknown') return 'unknownReceipt';
  if (status === 'preparing') return 'receiptPreparing';
  if (status === 'pending') return 'receiptPending';
  if (status === 'rejected') return 'commandError';
  return status;
}

// Only these can still change, or block a schedule or a native shortcut. An acknowledged,
// refused or never sent command has nothing left to verify and is kept as history.
const needsCheck = (record: ReceiptRecord) =>
  record.scheduleBlocked === true ||
  record.nativeBlocked === true ||
  (!record.reviewed && ['unknown', 'pending', 'preparing'].includes(record.status));

export function CommandJournal({
  busy,
  readOnly,
  csrf,
  dateFormat,
  address,
  scopedPath,
  t,
}: {
  busy: boolean;
  readOnly?: boolean;
  csrf: string;
  dateFormat: Intl.DateTimeFormat;
  t: (key: TextKey) => string;
  address: RuntimeAddress;
  scopedPath: (path: string) => string;
}) {
  const [records, setRecords] = useState<ReceiptRecord[]>();
  const [failure, setFailure] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState<string>();
  const [unchanged, setUnchanged] = useState<string>();
  const [confirm, setConfirm] = useState<ReceiptRecord>();
  useEffect(() => {
    if (busy) return;
    const abort = new AbortController();
    setFailure(false);
    read(scopedPath('/commands'), decodeReceiptRecords, 'GET', undefined, undefined, abort.signal)
      .then(value => {
        if (!abort.signal.aborted) setRecords(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailure(true);
      });
    return () => abort.abort();
  }, [attempt, busy, scopedPath]);

  async function check(id: string, review?: { scheduleRevision?: string }) {
    setChecking(id);
    setFailure(false);
    setUnchanged(undefined);
    try {
      const next = review
        ? await read(scopedPath('/commands/' + encodeURIComponent(id)), decodeReceiptRecord, 'POST', review, csrf)
        : await readReceipt(id, undefined, address);
      if (next.id !== id) throw new Error('invalid receipt');
      const previous = records?.find(record => record.id === id);
      if (!review && previous && previous.status === next.status && previous.observation === next.observation)
        setUnchanged(id);
      setRecords(current => current?.map(record => (record.id === id ? next : record)));
    } catch {
      setFailure(true);
    } finally {
      setChecking(undefined);
    }
  }

  const attention = records?.filter(needsCheck) ?? [];
  const history = records?.filter(record => !needsCheck(record)) ?? [];
  return (
    <section id="command-journal" tabIndex={-1} className="panel detail" aria-label={t('commandJournal')}>
      <h2>{t('commandJournal')}</h2>
      <button
        type="button"
        className="secondary-button"
        disabled={busy || Boolean(checking)}
        onClick={() => setAttempt(value => value + 1)}
      >
        {t('refreshList')}
      </button>
      {failure ? (
        <p role="alert">{t('journalError')}</p>
      ) : !records ? (
        <p role="status">{t('loading')}</p>
      ) : records.length === 0 ? (
        <p>{t('journalEmpty')}</p>
      ) : null}
      {records && records.length > 0 && (
        <>
          {attention.length > 0 && (
            <p>
              {t('journalUnreviewed')}: {attention.length}
            </p>
          )}
          {attention.length === 0 && !failure && <p>{t('journalEmpty')}</p>}
          {attention.length > 0 && (
            <ul className="schedule-list">
              {attention.map(record => (
                <li key={record.id}>
                  <div>
                    <strong>{t(labels[record.kind ?? ''] ?? 'commandJournalItem')}</strong>
                    {Boolean(record.issuedAt) && <span>{dateFormat.format(record.issuedAt)}</span>}
                    <span role="status">
                      {t(
                        record.kind === 'startNativeShortcut' && record.status === 'verified'
                          ? 'nativeStartObserved'
                          : statusLabel(record.status),
                      )}
                    </span>
                    {record.nativeBlocked && <span>{t('nativeStartBlocked')}</span>}
                    {record.observation && (
                      <span role="status">
                        {t(
                          record.observation === 'matches'
                            ? 'receiptMatches'
                            : record.observation === 'differs'
                              ? 'receiptDiffers'
                              : 'receiptUnavailable',
                        )}
                      </span>
                    )}
                    {unchanged === record.id && <span role="status">{t('receiptUnchanged')}</span>}
                    {record.reviewed && <span>{t('receiptReviewed')}</span>}
                  </div>
                  <div className="feature-toolbar">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={busy || Boolean(checking)}
                      onClick={() => void check(record.id)}
                    >
                      {t('checkReceipt')}
                    </button>
                    {record.scheduleBlocked
                      ? record.scheduleRevision && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={busy || readOnly || Boolean(checking)}
                            onClick={() => setConfirm(record)}
                          >
                            {t('reviewSchedule')}
                          </button>
                        )
                      : !record.reviewed &&
                        !['preparing', 'pending', 'verified'].includes(record.status) && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={busy || readOnly || Boolean(checking)}
                            onClick={() => void check(record.id, {})}
                          >
                            {t('reviewReceipt')}
                          </button>
                        )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {history.length > 0 && (
            <details className="journal-history">
              <summary>
                {t('journalHistory')} ({history.length})
              </summary>
              <p className="info-copy">{t('journalHistoryHelp')}</p>
              <ul className="schedule-list">
                {history.map(record => (
                  <li key={record.id}>
                    <div>
                      <strong>{t(labels[record.kind ?? ''] ?? 'commandJournalItem')}</strong>
                      {Boolean(record.issuedAt) && <span>{dateFormat.format(record.issuedAt)}</span>}
                      <span>
                        {t(
                          record.kind === 'startNativeShortcut' && record.status === 'verified'
                            ? 'nativeStartObserved'
                            : statusLabel(record.status),
                        )}
                      </span>
                      {record.reviewed && <span>{t('receiptReviewed')}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {confirm && (
        <Modal title={t('reviewSchedule')} closeLabel={t('close')} close={() => setConfirm(undefined)}>
          <p>{t('reviewScheduleHelp')}</p>
          <button
            type="button"
            className="primary-button"
            disabled={busy || Boolean(checking)}
            onClick={() => {
              setConfirm(undefined);
              void check(confirm.id, { scheduleRevision: confirm.scheduleRevision });
            }}
          >
            {t('reviewScheduleConfirm')}
          </button>
        </Modal>
      )}
    </section>
  );
}

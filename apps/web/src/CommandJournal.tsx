import { useEffect, useState } from 'react';
import type { ReceiptRecord } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { isReceiptRecord, read, readReceipt } from './api';

const labels: Record<string, TextKey> = {
  start: 'start', pause: 'pause', resume: 'resume', stop: 'cancelWork', dock: 'dock',
  wash: 'wash', dry: 'dry', empty: 'empty', stopWash: 'stopWash', stopDry: 'stopDry',
  rooms: 'rooms', zone: 'zone', mode: 'mode', route: 'route', suction: 'suction', water: 'water',
  wetness: 'wetness', cleanGenius: 'cleanGenius', cleanGeniusMode: 'cleanGenius',
  setting: 'deviceSettings', resetConsumable: 'resetCounter', editMap: 'saveEdit',
  scheduleAdd: 'scheduleNew', scheduleToggle: 'schedules', scheduleDelete: 'scheduleDelete',
};

function statusLabel(status: ReceiptRecord['status']): TextKey {
  if (status === 'unknown') return 'unknownReceipt';
  if (status === 'preparing') return 'receiptPreparing';
  if (status === 'pending') return 'receiptPending';
  if (status === 'rejected') return 'commandError';
  return status;
}

export function CommandJournal({ busy, dateFormat, t }: {
  busy: boolean; dateFormat: Intl.DateTimeFormat; t: (key: TextKey) => string;
}) {
  const [records, setRecords] = useState<ReceiptRecord[]>();
  const [failure, setFailure] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState<string>();
  useEffect(() => {
    if (busy) return;
    const abort = new AbortController();
    setFailure(false);
    read<unknown>('/commands', 'GET', undefined, undefined, abort.signal).then(value => {
      if (!Array.isArray(value) || !value.every(isReceiptRecord)) throw new Error('invalid journal');
      if (!abort.signal.aborted) setRecords(value);
    }).catch(() => { if (!abort.signal.aborted) setFailure(true); });
    return () => abort.abort();
  }, [attempt, busy]);

  async function check(id: string) {
    setChecking(id);
    setFailure(false);
    try {
      const next = await readReceipt(id);
      setRecords(current => current?.map(record => record.id === id ? next : record));
    } catch { setFailure(true); }
    finally { setChecking(undefined); }
  }

  return <section className="panel detail" aria-label={t('commandJournal')}>
    <h2>{t('commandJournal')}</h2>
    <button type="button" className="secondary-button" disabled={busy || Boolean(checking)}
      onClick={() => setAttempt(value => value + 1)}>{t('refreshList')}</button>
    {failure ? <p role="alert">{t('journalError')}</p> :
      !records ? <p role="status">{t('loading')}</p> :
        records.length === 0 ? <p>{t('journalEmpty')}</p> : null}
    {records && records.length > 0 && <ul className="schedule-list">
      {records.map(record => <li key={record.id}>
        <div><strong>{t(labels[record.kind ?? ''] ?? 'commandJournalItem')}</strong>
          {Boolean(record.issuedAt) && <span>{dateFormat.format(record.issuedAt)}</span>}
          <span role="status">{t(statusLabel(record.status))}</span>
        </div>
        <button type="button" className="secondary-button" disabled={busy || Boolean(checking)}
          onClick={() => void check(record.id)}>{t('checkReceipt')}</button>
      </li>)}
    </ul>}
  </section>;
}

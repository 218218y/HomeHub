import { useState } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import type { AttentionNotice, FaultAlert } from '../../../packages/api-contracts';
import { faultCopy } from '../../../packages/i18n/faults';
import type { Language, TextKey } from '../../../packages/i18n';
import { Modal } from './Modal';

export function FaultAlerts({
  faults,
  attention = [],
  acknowledge,
  lang,
  t,
}: {
  faults: FaultAlert[];
  attention?: AttentionNotice[];
  acknowledge?: (id: string) => Promise<void>;
  lang: Language;
  t: (key: TextKey) => string;
}) {
  const [selected, setSelected] = useState<{ summary: string; help: string }>();
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const cards = [
    ...attention.map(notice => ({
      key: notice.id,
      notice: notice.id,
      note: false,
      copy:
        notice.kind === 'fault'
          ? faultCopy(notice.fault.meaning, lang)
          : ([t('dockingInterrupted'), t('dockingInterruptedHelp')] as const),
    })),
    ...faults.map(fault => ({
      key: String(fault.code),
      notice: undefined,
      note: [68, 114].includes(fault.meaning),
      copy: faultCopy(fault.meaning, lang),
    })),
  ];
  async function confirm(id: string) {
    if (!acknowledge || pending) return;
    setFailed(undefined);
    setPending(id);
    try {
      await acknowledge(id);
    } catch {
      setFailed(id);
    } finally {
      setPending(undefined);
    }
  }

  return (
    <>
      {cards.length > 0 && (
        <div className="map-alerts">
          {cards.map(({ key, notice, copy: [summary, help], note }) => {
            const Icon = note ? Info : TriangleAlert;
            return (
              <div className="map-warning fault-banner" data-note={note || undefined} key={key}>
                <Icon size={16} aria-hidden="true" />
                <div>
                  <div role="status">{summary}</div>
                  {notice && failed === notice && <div role="alert">{t('acknowledgeAlertFailed')}</div>}
                </div>
                <div className="fault-actions">
                  {help && (
                    <button
                      type="button"
                      className="text-button"
                      aria-label={`${t('faultDetails')} · ${summary}`}
                      onClick={() => setSelected({ summary, help })}
                    >
                      {t('faultDetails')}
                    </button>
                  )}
                  {notice && acknowledge && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={pending !== undefined}
                      aria-label={`${t('acknowledgeAlert')} · ${summary}`}
                      onClick={() => void confirm(notice)}
                    >
                      {t('acknowledgeAlert')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {selected && (
        <Modal title={selected.summary} closeLabel={t('close')} close={() => setSelected(undefined)}>
          <div className="fault-help">
            <p>{selected.help}</p>
          </div>
        </Modal>
      )}
    </>
  );
}

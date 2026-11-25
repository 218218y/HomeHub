import { useState } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import type { FaultAlert } from '../../../packages/api-contracts';
import { faultCopy } from '../../../packages/i18n/faults';
import type { Language, TextKey } from '../../../packages/i18n';
import { Modal } from './Modal';

export function FaultAlerts({ faults, lang, t }: {
  faults: FaultAlert[]; lang: Language; t: (key: TextKey) => string;
}) {
  const [selected, setSelected] = useState<FaultAlert>();
  const selectedCopy = selected && faultCopy(selected.meaning, lang);

  return <>
    {faults.length > 0 && <div className="map-alerts">
      {faults.map(fault => {
        const [summary, help] = faultCopy(fault.meaning, lang);
        const note = fault.meaning === 68 || fault.meaning === 114;
        const Icon = note ? Info : TriangleAlert;
        return <div className="map-warning fault-banner" data-note={note || undefined} key={fault.code}>
          <Icon size={16} aria-hidden="true"/>
          <div role="status">{summary}</div>
          {help && <button type="button" className="text-button" aria-label={`${t('faultDetails')} · ${summary}`}
            onClick={() => setSelected(fault)}>{t('faultDetails')}</button>}
        </div>;
      })}
    </div>}
    {selected && selectedCopy && <Modal title={selectedCopy[0]} closeLabel={t('close')} close={() => setSelected(undefined)}>
      <div className="fault-help"><p>{selectedCopy[1]}</p></div>
    </Modal>}
  </>;
}

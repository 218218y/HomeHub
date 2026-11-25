import { useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import type { FaultAlert } from '../../../packages/api-contracts';
import { faultCopy } from '../../../packages/i18n/faults';
import type { Language, TextKey } from '../../../packages/i18n';
import { Modal } from './Modal';

export function FaultAlerts({ faults, lang, t }: {
  faults: FaultAlert[]; lang: Language; t: (key: TextKey) => string;
}) {
  const [selected, setSelected] = useState<FaultAlert>();
  const describe = ({ code }: FaultAlert) => `${t('fault')} ${code}`;
  const selectedCopy = selected && faultCopy(selected.meaning, lang);

  return <>
    {faults.length > 0 && <div className="map-alerts">
      {faults.map(fault => {
        const [summary, help] = faultCopy(fault.meaning, lang);
        return <div className="map-warning fault-banner" key={fault.code}>
          <TriangleAlert size={16} aria-hidden="true"/>
          <div role="status"><strong>{describe(fault)}</strong><span> · {summary}</span></div>
          {help && <button type="button" className="text-button" aria-label={`${t('faultDetails')} · ${describe(fault)}`}
            onClick={() => setSelected(fault)}>{t('faultDetails')}</button>}
        </div>;
      })}
    </div>}
    {selected && selectedCopy && <Modal title={describe(selected)} closeLabel={t('close')} close={() => setSelected(undefined)}>
      <div className="fault-help"><h3>{selectedCopy[0]}</h3><p>{selectedCopy[1]}</p></div>
    </Modal>}
  </>;
}

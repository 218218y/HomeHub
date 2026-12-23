import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { Receipt, Consumable } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { Modal } from './Modal';

export function Maintenance({
  parts,
  disabled,
  idle,
  reset,
  t,
}: {
  parts: Consumable[];
  disabled: boolean;
  idle: boolean;
  reset: (id: number) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
}) {
  const [selected, setSelected] = useState<Consumable>();
  const canReset = !disabled && idle;
  return (
    <section className="panel detail maintenance">
      <h2>{t('consumables')}</h2>
      {parts.length ? (
        <ul className="maintenance-list">
          {parts.map(part => (
            <li className="life" key={part.id}>
              <strong>{t(part.name as TextKey)}</strong>
              <span className="life-meter" data-low={part.percent != null && part.percent <= 10}>
                {part.percent != null && (
                  <progress aria-label={t(part.name as TextKey)} value={part.percent} max={100} />
                )}
                <b dir="ltr">{part.percent == null ? '—' : `${part.percent}%`}</b>
              </span>
              <span className="life-hours">{part.hours == null ? '—' : `${part.hours} ${t('hoursLeft')}`}</span>
              {part.canReset && (
                <button
                  type="button"
                  className="secondary-button reset-counter"
                  aria-label={`${t('resetCounter')} · ${t(part.name as TextKey)}`}
                  disabled={!canReset}
                  onClick={() => setSelected(part)}
                >
                  <RotateCcw size={13} />
                  {t('resetCounter')}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t('unknown')}</p>
      )}
      {!idle && parts.length > 0 && <p className="info-copy">{t('countersIdle')}</p>}
      {selected && (
        <Modal title={t('confirmCounter')} closeLabel={t('close')} close={() => setSelected(undefined)}>
          <div className="edit-confirm">
            <strong>{t(selected.name as TextKey)}</strong>
            <p>{t('counterHelp')}</p>
            <div className="edit-confirm-actions">
              <button
                type="button"
                className="primary-button"
                disabled={!canReset}
                onClick={async () => {
                  if ((await reset(selected.id))?.status === 'verified') setSelected(undefined);
                }}
              >
                {t('resetCounter')}
              </button>
              <button type="button" className="secondary-button" onClick={() => setSelected(undefined)}>
                {t('cancelEdit')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

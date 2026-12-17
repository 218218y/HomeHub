import { useEffect, useId, useRef, useState } from 'react';
import { Droplets, Waves } from 'lucide-react';
import type { Receipt, StationMaintenance, StationMaintenanceAction } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { Modal } from './Modal';

const details = {
  drainRobotWater: { hint: 'drainRobotWaterHint', Icon: Droplets },
  cleanStation: { hint: 'cleanStationHint', Icon: Waves },
} as const;

/** Actions are advertised by the engine, not inferred from the device name.
 * The server checks fresh readiness again when the user confirms. */
export function StationMaintenanceControls({ actions, disabled, status, t, start }: {
  actions?: readonly StationMaintenance[];
  disabled: boolean;
  status?: string;
  t: (key: TextKey) => string;
  start: (kind: StationMaintenanceAction) => Promise<Receipt | undefined>;
}) {
  const [confirmation, setConfirmation] = useState<StationMaintenanceAction>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  // A capability that disappeared during a refresh should not silently reopen
  // an old confirmation when it becomes available again.
  useEffect(() => {
    if (confirmation && !actions?.some(action => action.kind === confirmation)) setConfirmation(undefined);
  }, [actions, confirmation]);
  if (!actions?.length) return null;
  const activity = status === 'stationDrainingWater' || status === 'stationCleaningWashboard' ? status : undefined;
  const available = (kind: StationMaintenanceAction) =>
    !disabled && actions.some(action => action.kind === kind && action.available);
  return <section className="panel detail station-maintenance-panel" aria-label={t('stationMaintenance')}>
    <h2>{t('stationMaintenance')}</h2>
    {actions.map(({ kind }) => {
      const { hint, Icon } = details[kind];
      return <div className="robot-setting-row" key={kind}>
        <span className="small-icon"><Icon size={17} aria-hidden="true"/></span>
        <div><strong>{t(kind)}</strong><small>{t(hint)}</small></div>
        <button type="button" className="secondary-button" aria-label={t(kind)} disabled={!available(kind)}
          onClick={() => setConfirmation(kind)}>{t('stationMaintenanceStart')}</button>
      </div>;
    })}
    {activity ? <p className="info-copy" role="status">{t(activity)}</p> : actions.every(action => !available(action.kind)) &&
      <p className="info-copy" role="status">{t('stationMaintenanceUnavailable')}</p>}
    {confirmation && actions.some(action => action.kind === confirmation) &&
      <Modal title={t('stationMaintenanceConfirm')} descriptionId={descriptionId} initialFocusRef={cancelRef}
        closeLabel={t('stationMaintenanceKeep')} close={() => setConfirmation(undefined)}>
        <p id={descriptionId}>{t(details[confirmation].hint)}</p>
        <div className="work-confirm-actions">
          <button type="button" ref={cancelRef} className="secondary-button" onClick={() => setConfirmation(undefined)}>
            {t('stationMaintenanceKeep')}
          </button>
          <button type="button" className="primary-button" disabled={!available(confirmation)}
            onClick={() => {
              if (!available(confirmation)) return;
              setConfirmation(undefined);
              void start(confirmation);
            }}>{t('stationMaintenanceStart')}</button>
        </div>
      </Modal>}
  </section>;
}

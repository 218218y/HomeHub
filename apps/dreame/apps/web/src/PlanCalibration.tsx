import { useId } from 'react';
import { ChevronDown, MapPinOff, ShieldCheck, ShieldOff } from 'lucide-react';
import { WorkConfirmation } from './WorkConfirmation';
import type { PlanZonesProps } from './zones/types';
import { usePlanZones } from './zones/usePlanZones';
import { ZoneEditor } from './zones/ZoneEditor';
import { ZoneNotes } from './zones/ZoneNotes';
import { ZoneOptions } from './zones/ZoneOptions';

export function PlanCalibration(props: PlanZonesProps) {
  const model = usePlanZones(props);
  const {
    t,
    open,
    busy,
    problem,
    notice,
    optionsOpen,
    setOptionsOpen,
    dryingZone,
    setDryingZone,
    current,
    applied,
    canApply,
    yields,
    toggleDisabled,
    toggle,
    perform,
    applyAfterDrying,
    confirmation,
  } = model;
  const optionsId = useId();
  return (
    <section className="control-group plan-card zone-card" aria-label={t('zoneTitle')}>
      <div className="zone-row">
        <button
          type="button"
          className="secondary-button zone-toggle"
          data-active={applied || undefined}
          disabled={toggleDisabled}
          onClick={toggle}
        >
          {applied ? <ShieldOff size={17} aria-hidden="true" /> : <ShieldCheck size={17} aria-hidden="true" />}
          <span>{t(applied ? 'planManualRemove' : 'planManualApply')}</span>
        </button>
        <button
          type="button"
          className="secondary-button zone-more"
          aria-expanded={optionsOpen}
          aria-controls={optionsId}
          aria-label={current ? `${t('zoneOptions')}: ${current.name}` : t('zoneOptions')}
          onClick={() => setOptionsOpen(value => !value)}
        >
          <MapPinOff size={16} aria-hidden="true" />
          <bdi>{current?.name ?? t('zoneChooseOne')}</bdi>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      </div>
      <ZoneNotes model={model} />
      {optionsOpen && <ZoneOptions model={model} id={optionsId} />}
      {!open && problem && (
        <p role="alert" className="dialog-error">
          {t(problem)}
        </p>
      )}
      {!open && notice && <p role="status">{t(notice)}</p>}
      {dryingZone && (
        <WorkConfirmation
          title={t('zoneStopDryingTitle')}
          description={t('zoneStopDryingHelp')}
          target={dryingZone.name}
          targetLabel={t('planManualApply')}
          keepLabel={t('keepDrying')}
          keepHint={t('keepWorkHint')}
          closeLabel={t('close')}
          confirmLabel={t('zoneStopDryingApply')}
          disabled={busy || !(yields || canApply)}
          close={() => setDryingZone(undefined)}
          confirm={() => {
            setDryingZone(undefined);
            void (canApply ? perform(dryingZone, 'apply') : applyAfterDrying(dryingZone));
          }}
        />
      )}
      {open && <ZoneEditor model={model} />}
      {confirmation}
    </section>
  );
}

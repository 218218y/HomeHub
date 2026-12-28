import type { TextKey } from '../../../../packages/i18n';
import type { PlanZonesModel } from './usePlanZones';
import type { RunState } from './useZoneRecords';

const runLabels: Record<RunState['phase'], TextKey> = {
  idle: 'planIdle',
  preparing: 'planPreparing',
  sweeping: 'planSweeping',
  mopping: 'planMopping',
  native: 'planNativeLocal',
  restoring: 'planRestoring',
  recovery: 'planRecovery',
  completed: 'planCompleted',
  interrupted: 'planInterrupted',
  held: 'planHeld',
};

/** What the map holds now, what the run does, and why the zone cannot be changed. */
export function ZoneNotes({ model }: { model: PlanZonesModel }) {
  const {
    t,
    snapshot,
    mapReady,
    canStop,
    canHold,
    busy,
    runState,
    cancel,
    verifyShortcutStop,
    selectedArea,
    optionsOpen,
    coordinated,
    coordinationKnown,
    sharedHold,
    held,
    localActive,
    active,
    usable,
    current,
    applied,
    coveredCurrent,
    yields,
  } = model;
  const status =
    sharedHold === 'held'
      ? 'mapHoldNative'
      : sharedHold === 'removing'
        ? 'mapHoldRemoving'
        : sharedHold === 'review'
          ? 'mapHoldReview'
          : 'mapHoldApplying';
  return (
    <>
      {sharedHold && (
        <p role="status" className="plan-run-status">
          {t(
            snapshot.coordinationUnknown
              ? 'coordinatedStatusStale'
              : snapshot.shortcutReview
                ? 'shortcutReview'
                : status,
          )}
        </p>
      )}
      {sharedHold && snapshot.shortcutReview && verifyShortcutStop && (
        <button
          type="button"
          className="secondary-button"
          disabled={!canStop || busy}
          onClick={() => void verifyShortcutStop.ask(snapshot.sharedRun!.id)}
        >
          {t(verifyShortcutStop.label)}
        </button>
      )}
      {!sharedHold && runState && runState.phase !== 'idle' && (
        <p className="plan-run-status" role="status">
          {t(held && runState.restriction !== 'active' ? 'planHeldUnverified' : runLabels[runState.phase])}
        </p>
      )}
      {!sharedHold && localActive && (
        <button type="button" className="secondary-button" disabled={!canStop} onClick={() => void cancel()}>
          {t('cancelWork')}
        </button>
      )}
      {coveredCurrent && !applied && <p className="info-copy">{t('planRestrictionPermanent')}</p>}
      {mapReady && current && !usable.includes(current) && <p className="info-copy">{t('zoneInvalidGeometry')}</p>}
      {!active && !busy && snapshot.workActive === true && (
        <p className="info-copy">{t(yields ? 'zoneDryingFirst' : 'zoneRobotBusy')}</p>
      )}
      {coordinated && !canHold && !active && snapshot.workActive !== true && mapReady && (
        <p className="info-copy">{t(coordinationKnown ? 'mapHoldUnavailable' : 'mapHoldCoordinationReconnect')}</p>
      )}
      {!mapReady && <p className="info-copy">{t('planActiveMap')}</p>}
      {selectedArea && !optionsOpen && (
        <p className="info-copy" role="status">
          {t('zoneIncludeInPlan')}: <bdi>{selectedArea.name}</bdi>
        </p>
      )}
    </>
  );
}

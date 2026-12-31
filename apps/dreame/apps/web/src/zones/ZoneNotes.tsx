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
    canStop,
    busy,
    runState,
    cancel,
    verifyShortcutStop,
    selectedArea,
    optionsOpen,
    sharedHold,
    held,
    localActive,
    applied,
    yields,
    blocked,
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
      {blocked && (
        <p role="status" className="info-copy">
          {t(blocked)}
        </p>
      )}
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
      {!applied && !blocked && !busy && yields && <p className="info-copy">{t('zoneDryingFirst')}</p>}
      {selectedArea && !optionsOpen && (
        <p className="info-copy" role="status">
          {t('zoneIncludeInPlan')}: <bdi>{selectedArea.name}</bdi>
        </p>
      )}
    </>
  );
}

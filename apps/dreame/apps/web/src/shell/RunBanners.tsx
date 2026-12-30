import type { TextKey } from '../../../../packages/i18n';
import type { Dashboard } from '../robot/useDashboard';

type SharedRun = NonNullable<Dashboard['robot']['sharedRun']>;

const runNotices: readonly TextKey[] = [
  'coordinatedControlAccepted',
  'coordinatedControlConfirmed',
  'coordinatedStopAccepted',
];

/** A notice about the run itself is shown on the run's own line, not floating over the page. */
export function runNotice({ robot, robotView }: Dashboard) {
  const { notice } = robotView;
  return !robot.mapHold && robot.sharedRun && notice && runNotices.includes(notice) ? notice : undefined;
}

function heldAreaText({ robot, snapshot }: Dashboard): TextKey {
  if (!robot.coordinationFresh) return 'coordinatedStatusStale';
  if (snapshot.shortcutReview) return 'shortcutReview';
  if (robot.mapHold === 'held') return robot.heldNative ? 'mapHoldNative' : 'mapHoldHeld';
  if (robot.mapHold === 'removing') return 'mapHoldRemoving';
  return robot.mapHold === 'review' ? 'mapHoldReview' : 'mapHoldApplying';
}

function runText({ robot }: Dashboard, run: SharedRun): TextKey {
  if (!robot.coordinationFresh) return 'coordinatedStatusStale';
  if (run.state === 'cancel_review') {
    if (run.stopVerified) return 'coordinatedStopVerified';
    return run.stopUnconfirmed ? 'coordinatedStopUnconfirmed' : 'coordinatedStopping';
  }
  if (run.stationPending) return 'coordinatedStationPending';
  if (run.startUnconfirmed) return 'coordinatedStartUnconfirmed';
  if (run.state === 'review') return 'coordinatedReview';
  if (robot.phase === 'paused' || (run.state === 'ready' && run.controlPaused)) return 'coordinatedPaused';
  return run.state === 'ready' ? 'coordinatedQueued' : 'coordinatedExecuting';
}

function HeldArea({ dashboard, run }: { dashboard: Dashboard; run: SharedRun }) {
  const { t, robot, access, snapshot, plan, command, work } = dashboard;
  return (
    <div className="map-warning" data-note="true">
      <p role="status">{t(heldAreaText(dashboard))}</p>
      {robot.mapHold !== 'removing' && (
        <button
          type="button"
          className="secondary-button"
          disabled={plan.stopDisabled || !access.canStop}
          onClick={() =>
            void command({ kind: run.nativeHoldControl ? 'removeMapHold' : 'coordinatedStop', run: run.id })
          }
        >
          {t('planManualRemove')}
        </button>
      )}
      {snapshot.shortcutReview && robot.heldNativeStop && (
        <button
          type="button"
          className="secondary-button"
          disabled={plan.stopDisabled}
          onClick={() => void work.verifyShortcutStop.ask(run.id)}
        >
          {t(work.verifyShortcutStop.label)}
        </button>
      )}
    </div>
  );
}

function RunProgress({ dashboard, run }: { dashboard: Dashboard; run: SharedRun }) {
  const { t, robot } = dashboard;
  const { pendingControl } = robot;
  const notice = runNotice(dashboard);
  return (
    <div className="map-warning" data-note="true" role="status">
      {t(runText(dashboard, run))} · {run.stage + 1}/{run.total}
      {robot.coordinationFresh && pendingControl && (
        <div>
          {t(
            pendingControl.status === 'unknown'
              ? 'coordinatedControlUnconfirmed'
              : pendingControl.action === 'pause'
                ? 'coordinatedPausePending'
                : 'coordinatedResumePending',
          )}
        </div>
      )}
      {notice && <div>{t(notice)}</div>}
    </div>
  );
}

/** What limits this page now, above every page. The held area has its place beside the map of the dashboard, and
 * the other pages say nothing of it. `offerHeldArea`: that place is missing, so it is offered here. */
export function RunBanners({ dashboard, offerHeldArea }: { dashboard: Dashboard; offerHeldArea: boolean }) {
  const { t, snapshot, session, robot, access, plan } = dashboard;
  const { sharedRun, mapHold, coordinationFresh } = robot;
  const note = (key: TextKey) => (
    <div className="map-warning" data-note="true" role="status">
      {t(key)}
    </div>
  );
  return (
    <>
      {access.readOnlyAccount && note('viewOnlyAccount')}
      {plan.localExecution && note('localExecutionEnabled')}
      {snapshot.exclusionBusy && !mapHold && note('planCommandLock')}
      {sharedRun && mapHold && offerHeldArea && <HeldArea dashboard={dashboard} run={sharedRun} />}
      {!sharedRun && snapshot.coordinationArmed && !coordinationFresh && (
        <div className="map-warning" data-note="true">
          <span role="status">{t('coordinationUnknown')}</span>
          <button type="button" className="text-button" onClick={session.refreshSession}>
            {t('retry')}
          </button>
        </div>
      )}
      {sharedRun && !mapHold && <RunProgress dashboard={dashboard} run={sharedRun} />}
    </>
  );
}

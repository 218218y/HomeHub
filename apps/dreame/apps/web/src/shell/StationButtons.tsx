import { Pause, Play, Square, Waves, Wind } from 'lucide-react';
import type { StationAction } from '../../../../packages/api-contracts';
import type { Dashboard } from '../robot/useDashboard';

const icons = { empty: Wind, dry: Wind, stopDry: Square, stopWash: Pause, wash: Waves } as const;

/** What the station offers now. An action that first cancels the present work asks before it. */
export function offeredStationActions({ snapshot, robot }: Dashboard): StationAction[] {
  const direct = snapshot.station;
  const afterCancel = (snapshot.stationAfterCancel ?? []).filter(
    action => action === 'dry' && !direct.includes('stopDry'),
  );
  return [...new Set([...direct, ...afterCancel])].filter(
    action => !robot.mapHold || action === 'stopDry' || (action === 'stopWash' && robot.heldNative),
  );
}

export function StationButtons({ dashboard }: { dashboard: Dashboard }) {
  const { t, snapshot, robot, access, plan, flights, work } = dashboard;
  const onTheWay = robot.phase === 'cleaning' || robot.phase === 'paused';
  return offeredStationActions(dashboard).map(action => {
    const direct = snapshot.station.includes(action);
    const label =
      action === 'wash' && snapshot.stationStatus === 'stationPaused'
        ? 'resumeWash'
        : onTheWay && action === 'wash'
          ? 'washDuringJob'
          : onTheWay && action === 'empty'
            ? 'emptyDuringJob'
            : action;
    const Icon = icons[action];
    const endsActivity = direct && (action === 'stopDry' || action === 'stopWash' || label === 'resumeWash');
    return (
      <button
        type="button"
        key={action}
        className="secondary-button"
        data-active-action={endsActivity || undefined}
        disabled={
          robot.mapHold && action === 'stopDry'
            ? !access.canControl || flights.pending || flights.stopping
            : plan.disabled
        }
        onClick={() => work.requestChange({ kind: action }, !direct)}
      >
        <Icon size={15} aria-hidden="true" />
        {t(label)}
      </button>
    );
  });
}

/** On the dashboard: the station, and starting a different cleaning in place of the present one. */
export function DashboardStation({ dashboard }: { dashboard: Dashboard }) {
  const { t, robot, plan, work } = dashboard;
  const canReplaceJob = !robot.mapHold && !robot.scopeLocked && robot.canCancel && Boolean(robot.jobAction);
  if (!offeredStationActions(dashboard).length && !canReplaceJob) return null;
  return (
    <div className="dashboard-station" role="group" aria-label={t('station')}>
      <StationButtons dashboard={dashboard} />
      {canReplaceJob && (
        <button
          type="button"
          className="secondary-button"
          disabled={plan.disabled || plan.independent || !plan.readyScope}
          onClick={work.startNew}
        >
          <Play size={15} aria-hidden="true" />
          {t('startNew')}
        </button>
      )}
    </div>
  );
}

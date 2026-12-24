import { Activity, Pause, Play, Square } from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import type { Dashboard } from '../robot/useDashboard';

export function statusText({ t, snapshot, robot }: Dashboard) {
  return robot.phase === 'stationBusy' && snapshot.stationStatus && snapshot.stationStatus !== 'stationIdle'
    ? t(snapshot.stationStatus as TextKey)
    : t(robot.phase);
}

/** The state of the robot, and the one action that continues or ends it. */
export function StatusControl({ dashboard }: { dashboard: Dashboard }) {
  const { t, demo, snapshot, robot, plan, command, work } = dashboard;
  const { phase, jobAction } = robot;
  if (!demo && !snapshot.device) return null;
  const station = snapshot.station;
  const action =
    jobAction ??
    (station.includes('stopDry')
      ? 'stopDry'
      : station.includes('stopWash')
        ? 'stopWash'
        : station.includes('wash') && snapshot.stationStatus === 'stationPaused'
          ? 'resumeWash'
          : undefined);
  const Icon =
    action === 'stopDry' ? Square : action === 'pause' || action === 'stopWash' ? Pause : action ? Play : Activity;
  const text = statusText(dashboard);
  return (
    <div className="map-status">
      <span className="map-status-caption">{t('robotState')}</span>
      {action ? (
        <button
          type="button"
          className="control-state"
          data-phase={phase}
          disabled={jobAction ? plan.jobDisabled : plan.disabled}
          aria-label={`${text} · ${t(action)}`}
          title={t(action)}
          onClick={() =>
            void (jobAction ? work.controlJob(jobAction) : command({ kind: action === 'resumeWash' ? 'wash' : action }))
          }
        >
          <Icon size={15} aria-hidden="true" />
          <span>{text}</span>
        </button>
      ) : (
        <span className="control-state" data-phase={phase}>
          <Icon size={15} aria-hidden="true" />
          {text}
        </span>
      )}
    </div>
  );
}

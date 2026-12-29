import { House, LogIn, Pause, Play, Square } from 'lucide-react';
import { startNotice } from '../robot/cleaningPlan';
import type { Dashboard } from '../robot/useDashboard';

/** The way out of the present work, when there is one. */
export function canCancelWork({ robot, access, snapshot, session }: Dashboard) {
  if (robot.mapHold) return robot.heldNativeStop && robot.canCancel;
  return (
    robot.exclusionBusy ||
    robot.canCancel ||
    (access.canStop && (snapshot.connection === 'stale' || session.streamLost))
  );
}

export function CancelButton({ dashboard }: { dashboard: Dashboard }) {
  const { t, robot, plan, work } = dashboard;
  if (!canCancelWork(dashboard)) return null;
  return (
    <button
      type="button"
      className="secondary-button cancel-work"
      disabled={plan.stopDisabled}
      onClick={() => work.requestChange({ kind: 'stop' })}
    >
      <Square size={16} />
      {t(robot.mapHold ? 'stopNativeCleaning' : 'cancelWork')}
    </button>
  );
}

/** Start or continue, return to the station, and cancel. */
export function JobButtons({ dashboard }: { dashboard: Dashboard }) {
  const { t, demo, snapshot, session, robot, draft, plan, work, account } = dashboard;
  const { phase, jobAction } = robot;
  const linked = demo || snapshot.device;
  const notice = startNotice(plan, robot, draft, snapshot);
  return (
    <div className="action-group">
      {notice && (
        <p className="info-copy" role="status">
          {t(notice)}
        </p>
      )}
      <button
        className="primary-button"
        disabled={
          linked
            ? (jobAction ? plan.jobDisabled : plan.disabled) || !plan.canStart || work.yielding
            : !session.available
        }
        onClick={linked ? (jobAction ? () => void work.controlJob(jobAction) : work.startNew) : account.openConnection}
      >
        {!linked ? <LogIn size={19} /> : jobAction === 'pause' ? <Pause size={19} /> : <Play size={19} />}
        {t(linked ? work.startLabel : account.connectLabel)}
      </button>
      <div className="secondary-row">
        <button
          className="secondary-button"
          disabled={plan.disabled || (!robot.canCancel && !['idle', 'error'].includes(phase))}
          onClick={() => work.requestChange({ kind: 'dock' })}
        >
          <House size={17} />
          {t('dock')}
        </button>
        <CancelButton dashboard={dashboard} />
      </div>
    </div>
  );
}

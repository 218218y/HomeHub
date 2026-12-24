import { BatteryCharging, House, Pause, Play, Square } from 'lucide-react';
import { ShortcutCard } from '../../../../../../shared/ui/react/HomeShortcuts';
import type { Dashboard } from '../robot/useDashboard';
import { Metric } from './Metric';
import { robotName } from './Navigation';
import { RobotMark } from './RobotMark';
import { statusText } from './StatusControl';

/** The small card that the home page embeds for one robot. */
export function ShortcutView({ dashboard, device }: { dashboard: Dashboard; device: string }) {
  const { t, demo, deviceId, session, snapshot, robotView, robot, plan, command, work } = dashboard;
  const { notice } = robotView;
  const { jobAction, inactive, mapHold } = robot;
  if (demo || deviceId !== device)
    return <ShortcutCard name="Dreame" state={session.engineVersion ? 'השואב אינו מחובר כשואב הפעיל' : 'טוען…'} />;
  const cancellable = mapHold ? robot.heldNativeStop && robot.canCancel : robot.exclusionBusy || robot.canCancel;
  return (
    <ShortcutCard
      name={robotName(dashboard)}
      className="dreame-shortcut-card"
      state={t(dashboard.connection)}
      notice={notice && t(notice)}
      icon={<RobotMark />}
    >
      <div className="shortcut-vacuum-status">
        <Metric
          label={t('battery')}
          value={snapshot.battery == null ? undefined : `${snapshot.battery}%`}
          icon={<BatteryCharging size={19} />}
        />
        <div className="shortcut-vacuum-scope">{statusText(dashboard)}</div>
      </div>
      <div className="shortcut-vacuum-actions">
        <button
          className="primary-button"
          disabled={jobAction ? plan.jobDisabled : plan.disabled || !inactive || !plan.canStart}
          onClick={jobAction ? () => void work.controlJob(jobAction) : work.startNew}
        >
          {jobAction === 'pause' ? <Pause size={17} /> : <Play size={17} />} {t(jobAction ?? 'start')}
        </button>
        <button
          className="secondary-button"
          disabled={plan.disabled || !inactive || robot.phase === 'docked'}
          onClick={() => void command({ kind: 'dock' })}
        >
          <House size={17} />
          {t('dock')}
        </button>
        {cancellable && robot.phase !== 'stationBusy' && (
          <button
            className="secondary-button cancel-work"
            disabled={plan.stopDisabled}
            onClick={() => void command({ kind: 'stop' })}
          >
            <Square size={16} />
            {t(mapHold ? 'stopNativeCleaning' : 'cancelWork')}
          </button>
        )}
      </div>
    </ShortcutCard>
  );
}

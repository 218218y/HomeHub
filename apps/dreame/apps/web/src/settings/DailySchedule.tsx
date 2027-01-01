import { Hint } from '../../../../../../shared/ui/react/Hint';
import { useState } from 'react';
import { Clock } from 'lucide-react';
import { isClockTime, type ChargingWindow } from '../../../../packages/api-contracts';
import type { RowProps } from './types';

/** One daily window: charging, quiet hours, an existing quiet task or a new one. */
export function DailySchedule({
  current,
  disabled,
  t,
  save,
  dnd = false,
  task,
  createRevision,
  cancelCreate,
}: {
  current: ChargingWindow;
  dnd?: boolean;
  task?: { id: number; weekdays: number; revision: string };
  createRevision?: string;
  cancelCreate?: () => void;
} & RowProps) {
  const [draft, setDraft] = useState<ChargingWindow>({
    enabled: current.enabled,
    start: current.start,
    end: current.end,
  });
  const creating = createRevision != null;
  const quiet = dnd || task != null || creating;
  const dirty =
    creating || draft.enabled !== current.enabled || draft.start !== current.start || draft.end !== current.end;
  const valid =
    isClockTime(draft.start) && isClockTime(draft.end) && ((!draft.enabled && !creating) || draft.start !== draft.end);
  function submit() {
    if (!dirty || !valid || disabled) return;
    if (createRevision != null) {
      void save({ kind: 'dndTaskAdd', value: { revision: createRevision, window: draft } }).then(receipt => {
        if (receipt?.status === 'verified') cancelCreate?.();
      });
    } else if (task) void save({ kind: 'dndTaskEdit', value: { id: task.id, revision: task.revision, window: draft } });
    else void save({ kind: quiet ? 'dndTaskWindow' : 'offPeakCharging', value: draft });
  }
  return (
    <Hint as="div" text={t(quiet ? 'dndScheduleHint' : 'offPeakChargingHint')}>
      {description => (
        <div
          className="robot-setting-row charging-row"
          role={task || creating ? 'group' : undefined}
          aria-label={task ? `${t('dndExistingTask')} ${task.id}` : creating ? t('dndNewTask') : undefined}
        >
          <span className="small-icon">
            <Clock size={17} />
          </span>
          <div>
            {task ? (
              <>
                <strong>
                  {t('dndExistingTask')} <bdi>{task.id}</bdi>
                </strong>
                <small>{t(task.weekdays === 127 ? 'dndTaskDaily' : 'dndTaskRepeatPreserved')}</small>
              </>
            ) : creating ? (
              <>
                <strong>{t('dndNewTask')}</strong>
                <small>{t('dndTaskDaily')}</small>
              </>
            ) : (
              <>
                <strong>{t(quiet ? 'dndSchedule' : 'offPeakCharging')}</strong>
                <small>{t(quiet ? 'dndScheduleHint' : 'offPeakChargingHint')}</small>
              </>
            )}
          </div>
          <button
            {...description}
            type="button"
            role="switch"
            className="settings-switch"
            aria-label={t(quiet ? 'dndEnabled' : 'chargingEnabled')}
            aria-checked={draft.enabled}
            disabled={disabled}
            onClick={() => setDraft(value => ({ ...value, enabled: !value.enabled }))}
          >
            <span />
          </button>
          <div className="charging-controls">
            <label>
              {t(quiet ? 'dndStart' : 'chargingStart')}
              <input
                type="time"
                dir="ltr"
                value={draft.start}
                disabled={disabled}
                onChange={event => setDraft(value => ({ ...value, start: event.target.value }))}
              />
            </label>
            <label>
              {t(quiet ? 'dndEnd' : 'chargingEnd')}
              <input
                type="time"
                dir="ltr"
                value={draft.end}
                disabled={disabled}
                onChange={event => setDraft(value => ({ ...value, end: event.target.value }))}
              />
            </label>
            <button type="button" className="secondary-button" disabled={disabled || !dirty || !valid} onClick={submit}>
              {t(creating ? 'dndAddTask' : quiet ? 'saveDndSchedule' : 'saveChargingSchedule')}
            </button>
            {creating && (
              <button type="button" className="secondary-button" disabled={disabled} onClick={cancelCreate}>
                {t('cancelEdit')}
              </button>
            )}
            {dirty && <small>{t('chargingUnsaved')}</small>}
            {!valid && <small role="status">{t('chargingInvalid')}</small>}
            {valid && draft.enabled && draft.start > draft.end && (
              <small>{t(quiet ? 'dndOvernight' : 'chargingOvernight')}</small>
            )}
          </div>
        </div>
      )}
    </Hint>
  );
}

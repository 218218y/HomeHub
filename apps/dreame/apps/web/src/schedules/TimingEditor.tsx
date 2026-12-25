import { WeekdayPicker } from '../../../../../../shared/ui/react/WeekdayPicker';
import { isClockTime } from '../../../../packages/api-contracts';
import { Modal } from '../Modal';
import { days } from './choices';
import type { SchedulesModel } from './useSchedules';

/** Changes when a saved schedule runs. */
export function TimingEditor({
  model,
  timing,
}: {
  model: SchedulesModel;
  timing: NonNullable<SchedulesModel['timing']>;
}) {
  const { demo, t, list, busy, locked, online, setTiming, write } = model;
  const valid = isClockTime(timing.time) && (!timing.original.weekly || timing.days.some(Boolean));
  return (
    <Modal title={t('scheduleEditTiming')} closeLabel={t('close')} close={() => setTiming(undefined)}>
      <form
        className="schedule-form"
        onSubmit={event => {
          event.preventDefault();
          if (!valid) return;
          void write(
            { kind: 'editTiming', id: timing.original.id, time: timing.time, days: timing.days },
            timing.revision,
          );
        }}
      >
        <p>{t('scheduleTimingHint')}</p>
        <div className="schedule-fields">
          <label>
            {t('scheduleTime')}
            <input
              type="time"
              dir="ltr"
              required
              value={timing.time}
              disabled={busy}
              onChange={e => setTiming({ ...timing, time: e.target.value })}
            />
          </label>
        </div>
        {timing.original.weekly && (
          <WeekdayPicker
            label={t('scheduleDays')}
            names={days.map(day => t(day))}
            buttonClass="secondary-button"
            disabled={busy}
            chosen={day => timing.days[day]!}
            toggle={day => setTiming({ ...timing, days: timing.days.map((on, i) => (i === day ? !on : on)) })}
          />
        )}
        <button
          className="primary-button"
          disabled={
            locked ||
            !online ||
            (!demo && timing.revision !== list?.revision) ||
            !valid ||
            (timing.time === timing.original.time && timing.days.every((on, i) => on === timing.original.days[i]))
          }
        >
          {t('saveSetting')}
        </button>
      </form>
    </Modal>
  );
}

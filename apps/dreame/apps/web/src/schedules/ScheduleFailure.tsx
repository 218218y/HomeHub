import type { SchedulesModel } from './useSchedules';

/** A write or a read that failed, inside the open editor. */
export function ScheduleFailure({ model }: { model: SchedulesModel }) {
  const { t, failed, reload } = model;
  if (!failed) return null;
  return (
    <>
      <p role="alert" className="feature-error">
        {t('scheduleError')}
      </p>
      <button type="button" className="secondary-button" onClick={reload}>
        {t('refreshList')}
      </button>
    </>
  );
}

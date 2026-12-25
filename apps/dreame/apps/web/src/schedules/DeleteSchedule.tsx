import { Modal } from '../Modal';
import { ScheduleFailure } from './ScheduleFailure';
import type { SchedulesModel } from './useSchedules';

export function DeleteSchedule({ model, id }: { model: SchedulesModel; id: number }) {
  const { t, busy, failed, deleteRevision, setDeleteId, write } = model;
  return (
    <Modal title={t('scheduleDeleteTitle')} closeLabel={t('close')} close={() => setDeleteId(undefined)}>
      <div className="edit-confirm">
        <p>{t('scheduleDeleteText')}</p>
        <ScheduleFailure model={model} />
        <button
          type="button"
          className="primary-button cancel-work-confirm"
          disabled={busy || failed}
          onClick={() => void write({ kind: 'delete', id }, deleteRevision)}
        >
          {t('scheduleDelete')}
        </button>
      </div>
    </Modal>
  );
}

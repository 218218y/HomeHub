import type { ScheduleRoomSettings } from '../../../../packages/api-contracts';
import { Modal } from '../Modal';
import { validRoomSettings } from '../scheduleDraft';
import { ScheduleOptions } from './ScheduleOptions';
import type { SchedulesModel } from './useSchedules';

/** Changes how each room of a saved schedule is cleaned. */
export function RoomsEditor({
  model,
  roomEdit,
}: {
  model: SchedulesModel;
  roomEdit: NonNullable<SchedulesModel['roomEdit']>;
}) {
  const { snapshot, demo, t, list, busy, locked, online, nameOf, setRoomEdit, write } = model;
  const savable =
    (demo || typeof snapshot.wetness === 'number') &&
    roomEdit.tasks.every(validRoomSettings) &&
    JSON.stringify(roomEdit.tasks) !== JSON.stringify(roomEdit.original.roomTasks);
  return (
    <Modal title={t('scheduleEditRooms')} closeLabel={t('close')} close={() => setRoomEdit(undefined)}>
      <form
        className="schedule-form"
        onSubmit={event => {
          event.preventDefault();
          if (!savable) return;
          void write({ kind: 'editRooms', id: roomEdit.original.id, tasks: roomEdit.tasks }, roomEdit.revision);
        }}
      >
        <p>{t('scheduleRoomHint')}</p>
        {roomEdit.tasks.map((task, index) => {
          const update = (value: Partial<ScheduleRoomSettings>) =>
            setRoomEdit(
              current =>
                current && {
                  ...current,
                  tasks: current.tasks.map((entry, i) => (index === i ? { ...entry, ...value } : entry)),
                },
            );
          return (
            <fieldset className="schedule-room-editor" key={task.room} disabled={busy}>
              <legend>
                {t('rooms')} · {demo ? nameOf(task.room) : `#${task.room}`}
              </legend>
              <ScheduleOptions value={task} update={update} t={t} />
            </fieldset>
          );
        })}
        <button
          className="primary-button"
          disabled={locked || !online || (!demo && roomEdit.revision !== list?.revision) || !savable}
        >
          {t('saveSetting')}
        </button>
      </form>
    </Modal>
  );
}

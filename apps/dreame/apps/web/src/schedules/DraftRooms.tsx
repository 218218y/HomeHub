import { ArrowDown, ArrowUp } from 'lucide-react';
import type { ScheduleDraft } from '../../../../packages/api-contracts';
import { moveScheduleRoom, roomDefaults, validRoomSettings, withScheduleRooms } from '../scheduleDraft';
import { ScheduleOptions } from './ScheduleOptions';
import type { SchedulesModel } from './useSchedules';

type Props = { model: SchedulesModel; draft: ScheduleDraft };

export function RoomChoices({ model, draft }: Props) {
  const { t, rooms, nameOf, busy, setDraft } = model;
  return (
    <div className="room-choices" role="group" aria-label={t('rooms')}>
      {rooms.map(room => (
        <button
          type="button"
          key={room.id}
          aria-pressed={draft.rooms.includes(room.id)}
          disabled={busy || (draft.roomTasks !== undefined && room.id > 63)}
          onClick={() =>
            setDraft(
              current =>
                current &&
                withScheduleRooms(
                  current,
                  current.rooms.includes(room.id)
                    ? current.rooms.filter(id => id !== room.id)
                    : [...current.rooms, room.id],
                ),
            )
          }
        >
          {nameOf(room.id)}
        </button>
      ))}
    </div>
  );
}

/** The rooms in the order the robot cleans them. */
export function RoomOrder({ model, draft }: Props) {
  const { t, nameOf, busy, setDraft } = model;
  return (
    <div className="schedule-room-order">
      <strong>{t('scheduleRoomOrder')}</strong>
      <ol>
        {draft.rooms.map((room, index) => (
          <li key={room}>
            <span>{nameOf(room)}</span>
            <button
              type="button"
              className="icon-button"
              disabled={busy || index === 0}
              aria-label={`${t('scheduleRoomEarlier')} ${nameOf(room)}`}
              onClick={() => setDraft(current => current && moveScheduleRoom(current, index, -1))}
            >
              <ArrowUp size={16} />
            </button>
            <button
              type="button"
              className="icon-button"
              disabled={busy || index === draft.rooms.length - 1}
              aria-label={`${t('scheduleRoomLater')} ${nameOf(room)}`}
              onClick={() => setDraft(current => current && moveScheduleRoom(current, index, 1))}
            >
              <ArrowDown size={16} />
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Lets every room of the schedule have its own settings. */
export function IndependentRooms({ model, draft }: Props) {
  const { t, busy, setDraft } = model;
  return (
    <label className="schedule-independent-option">
      <input
        type="checkbox"
        checked={draft.roomTasks !== undefined}
        disabled={
          busy ||
          (draft.roomTasks === undefined &&
            (!draft.rooms.every(room => room <= 63) || !validRoomSettings(roomDefaults(draft, 1))))
        }
        onChange={e => {
          const checked = e.target.checked;
          setDraft(
            current =>
              current && {
                ...current,
                roomTasks: checked ? current.rooms.map(room => roomDefaults(current, room)) : undefined,
              },
          );
        }}
      />
      <span>
        <strong>{t('scheduleIndependentRooms')}</strong>
        <small>{t('scheduleIndependentHint')}</small>
      </span>
    </label>
  );
}

/** One set of options for every room, or one for each. */
export function DraftOptions({ model, draft }: Props) {
  const { t, nameOf, busy, setDraft } = model;
  return draft.roomTasks === undefined ? (
    <ScheduleOptions
      value={draft}
      common
      t={t}
      update={value => setDraft(current => current && { ...current, ...value })}
    />
  ) : (
    draft.roomTasks.map(task => (
      <fieldset className="schedule-room-editor" key={task.room} disabled={busy}>
        <legend>{nameOf(task.room)}</legend>
        <ScheduleOptions
          value={task}
          t={t}
          update={value =>
            setDraft(
              current =>
                current && {
                  ...current,
                  roomTasks: current.roomTasks?.map(entry =>
                    entry.room === task.room ? { ...entry, ...value } : entry,
                  ),
                },
            )
          }
        />
      </fieldset>
    ))
  );
}

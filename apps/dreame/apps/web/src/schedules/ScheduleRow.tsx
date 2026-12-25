import { Clock3, Pencil, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { Schedule, ScheduleRoomSettings } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { days, modes, suction } from './choices';
import type { SchedulesModel } from './useSchedules';

/** One saved schedule: when, where, the switch and what can be edited. */
export function ScheduleRow({ model, item }: { model: SchedulesModel; item: Schedule }) {
  const { snapshot, demo, t, list, locked, nameOf, setTiming, setRoomEdit, setDeleteId, setDeleteRevision, write } =
    model;
  // A saved schedule names rooms by number only; the map now on screen may be another one.
  const roomLabel = (room: number) => (demo ? nameOf(room) : `#${room}`);
  return (
    <li>
      <span className="small-icon">
        <Clock3 size={17} />
      </span>
      <div>
        <strong dir="ltr">{item.time}</strong>
        <span>
          {t(item.weekly ? 'scheduleWeekly' : 'scheduleOnce')} ·{' '}
          {days
            .filter((_, i) => item.days[i])
            .map(t)
            .join(' ')}
        </span>
        <span>{item.rooms?.map(room => roomLabel(room)).join(' · ') || t('scheduleOther')}</span>
      </div>
      <button
        type="button"
        className="settings-switch"
        role="switch"
        aria-checked={item.enabled}
        aria-label={`${t(item.enabled ? 'scheduleDisable' : 'scheduleEnable')} ${item.time}`}
        disabled={locked}
        onClick={() => void write({ kind: 'toggle', id: item.id, enabled: !item.enabled }, list?.revision)}
      >
        <span />
      </button>
      <div className="schedule-row-actions">
        {(demo || item.timingEditable === true) && (
          <button
            type="button"
            className="icon-button"
            aria-label={`${t('scheduleEditTiming')} ${item.time}`}
            disabled={locked}
            onClick={() =>
              setTiming({ original: item, time: item.time, days: [...item.days], revision: list?.revision })
            }
          >
            <Pencil size={16} />
          </button>
        )}
        {item.roomTasks && (
          <button
            type="button"
            className="icon-button"
            aria-label={`${t('scheduleEditRooms')} ${item.time}`}
            title={t('scheduleEditRooms')}
            disabled={locked || (!demo && typeof snapshot.wetness !== 'number')}
            onClick={() => {
              if (item.roomTasks)
                setRoomEdit({
                  original: item,
                  tasks: item.roomTasks.map(task => ({ ...task })),
                  revision: list?.revision,
                });
            }}
          >
            <SlidersHorizontal size={16} />
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label={`${t('scheduleDelete')} ${item.time}`}
          disabled={locked}
          onClick={() => {
            setDeleteId(item.id);
            setDeleteRevision(list?.revision);
          }}
        >
          <Trash2 size={16} />
        </button>
      </div>
      {item.roomTasks && <RoomSummary tasks={item.roomTasks} t={t} roomLabel={roomLabel} />}
    </li>
  );
}

function RoomSummary({
  tasks,
  t,
  roomLabel,
}: {
  tasks: ScheduleRoomSettings[];
  t: (key: TextKey) => string;
  roomLabel: (room: number) => string;
}) {
  return (
    <details className="schedule-room-summary">
      <summary>
        {t('scheduleRoomDetails')} · {tasks.length}
      </summary>
      <div className="schedule-room-summary-grid">
        {tasks.map(task => (
          <div key={task.room}>
            <strong>{roomLabel(task.room)}</strong>
            <span>
              {t(modes[task.mode] ?? 'unknown')} · {t('passes')}: {task.passes}
              {task.mode !== 1 ? ` · ${t(suction[task.suction] ?? 'unknown')}` : ''}
              {task.mode !== 0 ? ` · ${t('wetness')}: ${task.wetness}/32` : ''}
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}

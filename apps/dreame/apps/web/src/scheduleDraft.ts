import { isClockTime, type ScheduleDraft, type ScheduleRoomSettings } from '../../../packages/api-contracts/index.ts';

export function validScheduleRoomId(id: number): boolean {
  return Number.isInteger(id) && id >= 1 && id <= 255;
}

export function validRoomSettings(task: ScheduleRoomSettings): boolean {
  return (
    validScheduleRoomId(task.room) &&
    task.room <= 63 &&
    Number.isInteger(task.passes) &&
    task.passes >= 1 &&
    task.passes <= 3 &&
    Number.isInteger(task.suction) &&
    task.suction >= 0 &&
    task.suction <= 3 &&
    Number.isInteger(task.mode) &&
    task.mode >= 0 &&
    task.mode <= 2 &&
    Number.isInteger(task.wetness) &&
    task.wetness >= 1 &&
    task.wetness <= 32
  );
}

export function roomDefaults(draft: ScheduleDraft, room: number): ScheduleRoomSettings {
  return { room, passes: draft.passes, suction: draft.suction, mode: draft.mode, wetness: draft.wetness };
}

// The selected order is authoritative. Reordering preserves the settings of
// each room; removing a room removes its task. New rooms inherit the defaults.
export function withScheduleRooms(draft: ScheduleDraft, rooms: number[]): ScheduleDraft {
  const tasks = draft.roomTasks;
  return {
    ...draft,
    rooms,
    roomTasks: tasks
      ? rooms.map(room => tasks.find(task => task.room === room) ?? roomDefaults(draft, room))
      : undefined,
  };
}

export function moveScheduleRoom(draft: ScheduleDraft, index: number, offset: -1 | 1): ScheduleDraft {
  const next = index + offset;
  const room = draft.rooms[index];
  const other = draft.rooms[next];
  if (room === undefined || other === undefined) return draft;
  const rooms = [...draft.rooms];
  [rooms[index], rooms[next]] = [other, room];
  return withScheduleRooms(draft, rooms);
}

export function validScheduleDraft(
  draft: ScheduleDraft,
  allowedRooms: ReadonlySet<number>,
  independent: boolean,
): boolean {
  return (
    isClockTime(draft.time) &&
    draft.days.length === 7 &&
    draft.days.some(Boolean) &&
    draft.rooms.length > 0 &&
    draft.rooms.length <= 63 &&
    new Set(draft.rooms).size === draft.rooms.length &&
    draft.rooms.every(room => validScheduleRoomId(room) && allowedRooms.has(room)) &&
    validRoomSettings(roomDefaults(draft, 1)) &&
    (draft.roomTasks === undefined ||
      (independent &&
        draft.roomTasks.length === draft.rooms.length &&
        draft.roomTasks.every((task, i) => task.room === draft.rooms[i] && validRoomSettings(task))))
  );
}

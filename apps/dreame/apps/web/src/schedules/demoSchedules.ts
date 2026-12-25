import type { Schedule, ScheduleChange } from '../../../../packages/api-contracts';
import { roomDefaults } from '../scheduleDraft';

/** What a change does to the schedules of the demonstration, which has no robot to ask. */
export function changeDemo(items: Schedule[], change: ScheduleChange): Schedule[] {
  switch (change.kind) {
    case 'toggle':
      return items.map(item => (item.id === change.id ? { ...item, enabled: change.enabled } : item));
    case 'editTiming':
      return items.map(item => (item.id === change.id ? { ...item, time: change.time, days: change.days } : item));
    case 'editRooms':
      return items.map(item => (item.id === change.id ? { ...item, roomTasks: change.tasks } : item));
    case 'delete':
      return items.filter(item => item.id !== change.id);
    case 'add': {
      const { time, days, weekly, rooms } = change.draft;
      return [
        ...items,
        {
          id: Math.max(0, ...items.map(item => item.id)) + 1,
          time,
          days,
          weekly,
          rooms,
          enabled: true,
          timingEditable: true,
          roomTasks: change.draft.roomTasks ?? rooms.map(room => roomDefaults(change.draft, room)),
        },
      ];
    }
  }
}

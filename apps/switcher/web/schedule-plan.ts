// What the schedules of a device look like in the week. No browser globals.
import { weekOrder, weekdayNames } from '../../../shared/ui/react/week.ts';
import type { Slot } from './contracts.ts';

/** The times and the days of a weekly schedule. Days are numbered from Monday, as the device does. */
export type Draft = Pick<Slot, 'start' | 'end' | 'days'>;

export const dayPresets = [
  { label: 'כל יום', days: weekOrder },
  { label: 'א׳–ה׳', days: weekOrder.slice(0, 5) },
  { label: 'ו׳–ש׳', days: weekOrder.slice(5) },
];
export const sameDays = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every(day => b.includes(day));

export const daysText = (days: readonly number[]) =>
  dayPresets.find(preset => sameDays(preset.days, days))?.label ??
  weekOrder
    .filter(day => days.includes(day))
    .map(day => weekdayNames[day])
    .join(' · ');

const day = 1440;
const minute = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

/** How long the device works, in minutes. An end before the start belongs to the next day. */
export const lengthOf = ({ start, end }: Pick<Draft, 'start' | 'end'>) => (minute(end) - minute(start) + day) % day;

/** Whether the schedule meets another active one of the same device at some time of the week. */
export function overlaps(draft: Draft, items: readonly Slot[], id?: string) {
  const windows = (item: Draft) =>
    item.days.map(index => {
      const start = index * day + minute(item.start);
      return { start, end: start + lengthOf(item) };
    });
  const requested = windows(draft);
  return items.some(
    item =>
      item.id !== id &&
      item.enabled &&
      windows(item).some(existing =>
        requested.some(range =>
          [-7 * day, 0, 7 * day].some(week => range.start + week < existing.end && range.end + week > existing.start),
        ),
      ),
  );
}

/** The parts of a day, from 0 to 1, in which the schedule works. What passes midnight continues in the next day. */
export function partsOf(draft: Draft, index: number) {
  const start = minute(draft.start) / day;
  const end = minute(draft.end) / day;
  if (end > start) return draft.days.includes(index) ? [{ from: start, to: end }] : [];
  return [
    ...(end > 0 && draft.days.includes((index + 6) % 7) ? [{ from: 0, to: end }] : []),
    ...(draft.days.includes(index) ? [{ from: start, to: 1 }] : []),
  ];
}

/** Gives each part the first line in which it does not cover an earlier one. */
export function inLines<T extends { from: number; to: number }>(parts: readonly T[]) {
  const ends: number[] = [];
  const placed = [...parts]
    .sort((a, b) => a.from - b.from)
    .map(part => {
      const free = ends.findIndex(end => end <= part.from);
      const line = free < 0 ? ends.length : free;
      ends[line] = part.to;
      return { ...part, line };
    });
  return { placed, lines: Math.max(1, ends.length) };
}

const houseClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
});
/** The day of the week in the house, and the part of it that has passed. */
export function houseTime(now = Date.now()) {
  const part = Object.fromEntries(houseClock.formatToParts(now).map(({ type, value }) => [type, value]));
  return {
    day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(part.weekday ?? ''),
    passed: minute(`${part.hour}:${part.minute}`) / day,
  };
}

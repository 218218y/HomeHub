import { join } from 'node:path';
import { data, optional, write } from './paths.mts';
import { EventJournal } from './event-journal.mts';

const file = join(data, 'events.json');
export const eventJournal = new EventJournal({
  read: () => optional(file, []),
  write: entries => write(file, entries),
});
type Level = 'info' | 'error';
let mirror: (id: string, action: string, outcome: string, level: Level) => void = () => {};
/** The supervisor also puts every event in the activity log. */
export function onEvent(report: typeof mirror) {
  mirror = report;
}
export function event(id: string, action: string, outcome: string, level: Level = 'info') {
  mirror(id, action, outcome, level);
  return eventJournal.record(id, action, outcome);
}
export const events = () => eventJournal.entries();

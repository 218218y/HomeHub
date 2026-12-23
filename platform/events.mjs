// @ts-check
import { join } from 'node:path';
import { data, optional, write } from './paths.mjs';
import { EventJournal } from './event-journal.mts';

const file = join(data, 'events.json');
export const eventJournal = new EventJournal({
  read: () => optional(file, []),
  write: entries => write(file, entries),
});
/** @typedef {'info' | 'error'} Level */
/** @type {(id: string, action: string, outcome: string, level: Level) => void} */
let mirror = () => {};
/** The supervisor also puts every event in the activity log. @param {typeof mirror} report */
export function onEvent(report) {
  mirror = report;
}
/** @param {string} id @param {string} action @param {string} outcome @param {Level} [level] */
export function event(id, action, outcome, level = 'info') {
  mirror(id, action, outcome, level);
  return eventJournal.record(id, action, outcome);
}
export const events = () => eventJournal.entries();

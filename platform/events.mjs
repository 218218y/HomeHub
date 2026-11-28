import { join } from 'node:path';
import { data, optional, write } from './paths.mjs';
import { EventJournal } from './event-journal.mts';

const file = join(data, 'events.json');
export const eventJournal = new EventJournal({ read: () => optional(file, []), write: entries => write(file, entries) });
export const event = (id, action, outcome) => eventJournal.record(id, action, outcome);
export const events = () => eventJournal.entries();

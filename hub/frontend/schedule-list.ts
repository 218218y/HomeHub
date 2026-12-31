import {
  civil,
  dateAfter,
  moment,
  nextTime,
  type Condition,
  type RuleApp,
  type StateTrigger,
  type Step,
} from '../../shared/contracts/home-rules.mts';
import type { HomeSchedule, Moment } from './home-schedule-contract.mts';
import { stepWords } from './rule-words.ts';
import type { StoredRule } from './rules-client.ts';

// One list of everything that the home does by itself, wherever it is kept.

export type Item = {
  key: string;
  title: string;
  enabled: boolean;
  /** Its only date has passed. */
  over: boolean;
  when: Moment | StateTrigger | null;
  end?: string | undefined;
  only: Condition[];
  steps: { app: RuleApp; names: string[]; words: string }[];
  next: number | null;
  note?: HomeSchedule['note'];
  native?: HomeSchedule;
  rule?: StoredRule;
};
/** The names of the devices, by application and identity. */
export type Names = (app: RuleApp, device: string) => string | undefined;

function ofSchedule(schedule: HomeSchedule, names: Names, now: number): Item {
  const { app, id, title, enabled, when, end, set, profile, note, devices } = schedule;
  const known = devices.map(device => names(app, device)).filter(name => name !== undefined);
  const at = when && 'date' in when ? moment(when.date, when.time) : null;
  // Climate and lighting count their next run themselves, with pauses and skips. The others do not tell it.
  const counted = app === 'climate' || app === 'lighting';
  const next = counted || !enabled || !when ? schedule.next : nextTime({ kind: 'time', ...when }, now);
  return {
    key: [app, devices[0], id].join('/'),
    title: title || known.join(', '),
    enabled,
    over: at !== null && at < now,
    when,
    end,
    only: [],
    steps: [{ app, names: known, words: profile ?? (set ? stepWords(app, set) : 'הגדרות שנשמרו באפליקציה') }],
    next: enabled ? next : null,
    note,
    native: schedule,
  };
}

/** Devices that are told the same thing stand together. */
function grouped(steps: readonly Step[], names: Names): Item['steps'] {
  const groups: Item['steps'] = [];
  for (const { app, device, name, set } of steps) {
    const words = stepWords(app, set);
    const shown = names(app, device) ?? name;
    const same = groups.find(group => group.app === app && group.words === words);
    if (same) same.names.push(shown);
    else groups.push({ app, names: [shown], words });
  }
  return groups;
}

function ofRule(rule: StoredRule, names: Names, now: number): Item {
  const { name, enabled, when, only, do: steps } = rule.value;
  const at = when.kind === 'time' && 'date' in when ? moment(when.date, when.time) : null;
  return {
    key: rule.id,
    title: name,
    enabled,
    over: at !== null && at < now,
    when,
    only,
    steps: grouped(steps, names),
    next: enabled && when.kind === 'time' ? nextTime(when, now) : null,
    rule,
  };
}

export function scheduleItems(
  schedules: readonly HomeSchedule[],
  rules: readonly StoredRule[],
  names: Names,
  now: number,
): Item[] {
  const items = [...rules.map(rule => ofRule(rule, names, now)), ...schedules.map(row => ofSchedule(row, names, now))];
  return items.sort(
    (a, b) =>
      Number(a.over) - Number(b.over) ||
      Number(b.enabled) - Number(a.enabled) ||
      (a.next ?? Infinity) - (b.next ?? Infinity) ||
      a.title.localeCompare(b.title, 'he'),
  );
}

export type Upcoming = { at: number; time: string; item: Item };
/** What is going to happen until the end of tomorrow, every occurrence on its own. */
export function upcoming(items: readonly Item[], now: number): { today: Upcoming[]; tomorrow: Upcoming[] } {
  const today = civil(now).date;
  const days = [today, dateAfter(today, 1)];
  const found: (Upcoming & { date: string })[] = [];
  for (const item of items) {
    const { when, next } = item;
    if (next === null || !when || !('time' in when)) continue;
    // From the next one on, so that what was paused or skipped is not promised.
    for (let at: number | null = next; at !== null; at = nextTime({ kind: 'time', ...when }, at + 60_000)) {
      const { date, time } = civil(at);
      if (!days.includes(date)) break;
      found.push({ at, time, date, item });
    }
  }
  found.sort((a, b) => a.at - b.at || a.item.title.localeCompare(b.item.title, 'he'));
  return {
    today: found.filter(({ date }) => date === days[0]),
    tomorrow: found.filter(({ date }) => date === days[1]),
  };
}

import {
  accepts,
  homeRule,
  limits,
  settable,
  type Condition,
  type HomeRule,
  type RuleApp,
  type StateTrigger,
  type Step,
  type Value,
} from '../../shared/contracts/home-rules.mts';
import type { Place, RestTrigger, WorkdaysCondition } from '../../shared/contracts/rest-days.mts';
import type { HomeSchedule, Moment, ScheduleValue } from './home-schedule-contract.mts';
import { suggestedTitle } from './rule-words.ts';
import type { StoredRule } from './rules-client.ts';

// What the editor holds, and where it belongs once it is saved: a schedule that an application can keep by itself
// is saved in that application, and anything more is a rule of the home.

export type Action = { app: RuleApp; devices: string[]; set: Record<string, Value> };
export type PartialReading = Partial<Omit<Extract<Condition, { kind: 'state' }>, 'kind'>>;
export type DraftCondition =
  { kind: 'hours'; from: string; to: string } | WorkdaysCondition | ({ kind: 'state' } & PartialReading);
export type Draft = {
  title: string;
  enabled: boolean;
  repeat: 'days' | 'date' | 'rest' | 'state';
  time: string;
  days: number;
  date: string;
  /** The hour of turning off again, or nothing. */
  end: string;
  rest: Omit<RestTrigger, 'kind'>;
  state: PartialReading & { minutes: number };
  only: DraftCondition[];
  actions: Action[];
};
type Named = (app: RuleApp, device: string) => string;

export const emptyDraft = (date: string, place: Place = 'jerusalem'): Draft => ({
  title: '',
  enabled: true,
  repeat: 'days',
  time: '20:00',
  days: 127,
  date,
  end: '',
  rest: { edge: 'before', minutes: 120, of: 'all', whole: true, place },
  state: { minutes: 0 },
  only: [],
  actions: [],
});

const sameSet = (a: Record<string, Value>, b: Record<string, Value>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([field, value]) => b[field] === value);

function timed(when: Moment) {
  return 'date' in when
    ? { repeat: 'date' as const, time: when.time, date: when.date }
    : { repeat: 'days' as const, time: when.time, days: when.days };
}
export function draftOfSchedule(schedule: HomeSchedule, date: string): Draft | null {
  const { app, title, devices, enabled, when, end = '', set } = schedule;
  if (!when || !set || schedule.manage !== 'all' || (schedule.note && schedule.note !== 'pending')) return null;
  return { ...emptyDraft(date), title, enabled, ...timed(when), end, actions: [{ app, devices, set }] };
}
export function draftOfRule({ value }: StoredRule, date: string): Draft {
  const { name, enabled, when, only, do: steps } = value;
  const actions: Action[] = [];
  for (const { app, device, set } of steps) {
    const same = actions.find(action => action.app === app && sameSet(action.set, set));
    if (same) same.devices.push(device);
    else actions.push({ app, devices: [device], set });
  }
  const empty = emptyDraft(date);
  if (when.kind === 'time') return { ...empty, title: name, enabled, ...timed(when), only, actions };
  if (when.kind === 'rest') {
    const { kind: _, ...rest } = when;
    return { ...empty, title: name, enabled, repeat: 'rest', rest, only, actions };
  }
  const { kind: _, ...state } = when;
  return { ...empty, title: name, enabled, repeat: 'state', state, only, actions };
}
/** The sunset is that of the place which the home already chose. */
export const placeOf = (rules: readonly StoredRule[]) =>
  rules.flatMap(({ value: { when } }) => (when.kind === 'rest' ? [when.place] : []))[0];

/** Leaves out what makes no sense beside the rest: a device that is turned off is told nothing more. */
export function tidy(app: RuleApp, set: Record<string, Value>): Record<string, Value> {
  if (set.power === false) return { power: false };
  const kinds = settable[app];
  const drop = (field: string) =>
    (field.startsWith('main_') && field !== 'main_power' && set.main_power === false) ||
    (field.startsWith('ambient_') && field !== 'ambient_power' && set.ambient_power === false) ||
    (field === 'favoriteLevel' && set.mode !== 2) ||
    (field === 'fanLevel' && set.mode !== 3) ||
    (field === 'minutes' && set.power !== true);
  return Object.fromEntries(
    Object.entries(set).filter(([field, value]) => kinds[field] && accepts(kinds[field], value) && !drop(field)),
  );
}

/** What usually belongs at the other edge of Shabbat and holidays: the same devices, turned the other way. */
export function returning(draft: Draft): Draft {
  const { rest, actions } = draft;
  const flipped = (set: Record<string, Value>) =>
    Object.fromEntries(
      Object.entries(set).map(([field, value]) => [field, value === true ? false : value === false || value]),
    );
  return {
    ...draft,
    title: '',
    rest: { ...rest, edge: rest.edge === 'before' ? 'after' : 'before', minutes: Math.max(rest.minutes, 60) },
    actions: actions.map(({ app, devices, set }) => ({ app, devices, set: tidy(app, flipped(set)) })),
  };
}

const only = (set: Record<string, Value>, ...fields: string[]) =>
  Object.keys(set).every(field => fields.includes(field));
/** Whether the application itself can turn the device off at another hour, in the same schedule. */
export function endable({ repeat, only: conditions, actions }: Draft): boolean {
  const [action, ...more] = actions;
  if (!action || more.length || conditions.length || repeat !== 'days') return false;
  const { app, set, devices } = action;
  if (app === 'climate') return set.power === true;
  if (app === 'lighting') return set.main_power === true || set.ambient_power === true;
  return app === 'switcher' && set.power === true && set.minutes === undefined && devices.length === 1;
}
/** The application that can keep this by itself, or null when it is a rule of the home. */
export function keeper(draft: Draft): RuleApp | null {
  const [action, ...more] = draft.actions;
  if (!action || more.length || draft.only.length || !['days', 'date'].includes(draft.repeat)) return null;
  const { app, set, devices } = action;
  if (app === 'climate') return typeof set.power === 'boolean' ? app : null;
  if (app === 'lighting') return app;
  if (app === 'switcher') return endable(draft) && draft.end ? app : null;
  if (app !== 'aircare' || devices.length > 1 || typeof set.power !== 'boolean') return null;
  return only(set, 'power', 'mode', 'favoriteLevel', 'fanLevel') ? app : null;
}

export type Problem = string;
/** What is still missing, in the order of the screen. */
export function missing(draft: Draft, today: string): Problem | null {
  const { repeat, time, days, date, state, end, actions } = draft;
  const reading = (part: PartialReading) =>
    part.app && part.device && part.field && part.op && part.value !== undefined;
  if (repeat === 'state') {
    if (!reading(state)) return 'בחרו מכשיר ומצב שממתינים לו';
  } else if (repeat !== 'rest') {
    if (!time) return 'בחרו שעה';
    if (repeat === 'days' && !days) return 'בחרו לפחות יום אחד';
    if (repeat === 'date' && (!date || date < today)) return 'בחרו תאריך מהיום והלאה';
  }
  if (
    draft.only.some(part =>
      part.kind === 'hours' ? !part.from || !part.to || part.from === part.to : part.kind === 'state' && !reading(part),
    )
  )
    return 'השלימו את התנאים, או הסירו את מה שאינו נחוץ';
  if (!actions.length) return 'הוסיפו לפחות פעולה אחת';
  if (actions.some(({ devices }) => !devices.length)) return 'בחרו מכשיר לכל פעולה';
  if (actions.some(({ set }) => !Object.keys(set).length)) return 'בחרו מה לבצע';
  if (actions.some(({ app, set }) => app === 'switcher' && set.power === undefined)) return 'בחרו הדלקה או כיבוי למתג';
  if (endable(draft) && end === time) return 'שעת הכיבוי צריכה להיות שונה משעת ההפעלה';
  const targets = actions.flatMap(({ app, devices }) => devices.map(device => app + device));
  if (new Set(targets).size !== targets.length) return 'אותו מכשיר מופיע בשתי פעולות. אחדו אותן לפעולה אחת.';
  if (!keeper(draft) && targets.length > limits.steps) return `אפשר לבחור עד ${limits.steps} מכשירים בכלל אחד`;
  return null;
}

const whenOf = ({ repeat, time, date, days }: Draft): Moment => (repeat === 'date' ? { time, date } : { time, days });
const stepsOf = ({ actions }: Draft, name: Named): Step[] =>
  actions.flatMap(({ app, devices, set }) => devices.map(device => ({ app, device, name: name(app, device), set })));
const titleOf = (draft: Draft, name: Named) => draft.title.trim() || suggestedTitle(stepsOf(draft, name));

export function scheduleOf(draft: Draft, name: Named): ScheduleValue {
  const { devices, set } = draft.actions[0]!;
  return {
    title: titleOf(draft, name),
    devices,
    enabled: draft.enabled,
    when: whenOf(draft),
    ...(draft.end && endable(draft) && { end: draft.end }),
    set,
  };
}
export function ruleOf(draft: Draft, name: Named): HomeRule {
  const { minutes, ...reading } = draft.state;
  const named = <T extends PartialReading>(part: T) => ({ ...part, name: name(part.app!, part.device!) });
  return homeRule({
    name: titleOf(draft, name),
    enabled: draft.enabled,
    when:
      draft.repeat === 'state'
        ? ({ kind: 'state', minutes, ...named(reading) } as StateTrigger)
        : draft.repeat === 'rest'
          ? { kind: 'rest', ...draft.rest }
          : { kind: 'time', ...whenOf(draft) },
    only: draft.only.map(part => (part.kind === 'state' ? named(part) : part)),
    do: stepsOf(draft, name),
  });
}

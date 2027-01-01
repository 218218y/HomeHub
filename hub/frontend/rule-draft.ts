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
import type { RestTrigger, WorkdaysCondition } from '../../shared/contracts/rest-days.mts';
import type { HomeSchedule, Moment, ScheduleValue } from './home-schedule-contract.mts';
import { suggestedTitle } from './rule-words.ts';
import type { StoredRule } from './rules-client.ts';

// What the editor holds, and where it belongs once it is saved: a schedule that an application can keep by itself
// is saved in that application, and anything more is a rule of the home.

export type Settings = Record<string, Value>;
/** One device and what it is told. */
export type Target = {
  device: string;
  set: Settings;
  /** It joined the others before it told what it can do, and takes over what they are told as soon as it does. */
  joining?: true;
};
/** What the devices of one application are told, each in its own way. */
export type Action = { app: RuleApp; targets: Target[] };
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

/** What is offered around Shabbat and holidays until a person chooses otherwise: two and a half hours from the sunset. */
export const margin = 150;

export const emptyDraft = (date: string): Draft => ({
  title: '',
  enabled: true,
  repeat: 'days',
  time: '20:00',
  days: 127,
  date,
  end: '',
  rest: { edge: 'before', minutes: margin, of: 'all', whole: true, place: 'bnei-brak' },
  state: { minutes: 0 },
  only: [],
  actions: [],
});

const sameSet = (a: Settings, b: Settings) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([field, value]) => b[field] === value);
/** Whether every device is told the same. */
export const alike = ([first, ...others]: readonly Target[]) =>
  !first || others.every(({ set }) => sameSet(first.set, set));

function timed(when: Moment) {
  return 'date' in when
    ? { repeat: 'date' as const, time: when.time, date: when.date }
    : { repeat: 'days' as const, time: when.time, days: when.days };
}
export function draftOfSchedule(schedule: HomeSchedule, date: string): Draft | null {
  const { app, title, devices, enabled, when, end = '', set } = schedule;
  if (!when || !set || schedule.manage !== 'all' || (schedule.note && schedule.note !== 'pending')) return null;
  return {
    ...emptyDraft(date),
    title,
    enabled,
    ...timed(when),
    end,
    actions: [{ app, targets: devices.map(device => ({ device, set })) }],
  };
}
export function draftOfRule({ value }: StoredRule, date: string): Draft {
  const { name, enabled, when, only, do: steps } = value;
  const actions: Action[] = [];
  for (const { app, device, set } of steps) {
    const same = actions.find(action => action.app === app);
    if (same) same.targets.push({ device, set });
    else actions.push({ app, targets: [{ device, set }] });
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
/** Leaves out what makes no sense beside the rest: a device that is turned off is told nothing more. */
export function tidy(app: RuleApp, set: Settings): Settings {
  if (set.power === false) return { power: false };
  const kinds = settable[app];
  const relative = app === 'lighting' && Object.keys(set).some(field => field.endsWith('_step'));
  const firstField = Object.keys(set)[0];
  if (relative && firstField?.endsWith('_step') && Object.keys(set).length > 1)
    return tidy(app, { [firstField]: set[firstField]! });
  const drop = (field: string) =>
    (relative && field.endsWith('_step') && field !== firstField) ||
    (field.startsWith('main_') && field !== 'main_power' && set.main_power === false) ||
    (field.startsWith('ambient_') && field !== 'ambient_power' && set.ambient_power === false) ||
    (field === 'favoriteLevel' && set.mode !== 2) ||
    (field === 'fanLevel' && set.mode !== 3) ||
    (field === 'minutes' && set.power !== true);
  return Object.fromEntries(
    Object.entries(set).filter(([field, value]) => kinds[field] && accepts(kinds[field], value) && !drop(field)),
  );
}

/** What a device can be told: its settings, and the values of a setting where it does not take every one. */
export type Offer = { can: readonly string[]; choices: Partial<Record<string, readonly Value[]>> };
const takes = ({ can, choices }: Offer, field: string, value: Value) =>
  can.includes(field) && (!choices[field]?.length || choices[field].includes(value));

/** Tells one setting to the devices that have it, and leaves the others as they are. Without a value it is left out. */
export function told(app: RuleApp, target: Target, offer: Offer, field: string, value: Value | undefined): Target {
  const { [field]: _, ...rest } = target.set;
  if (value === undefined) return { ...target, set: tidy(app, rest) };
  return takes(offer, field, value) ? { ...target, set: tidy(app, { ...rest, [field]: value }) } : target;
}

/** What a device that joins the others is told: what those that can be told the same all agree on. */
export function joined(app: RuleApp, others: readonly (Target & { offer: Offer })[], offer: Offer): Settings {
  // A camera is seldom chosen in order to turn it on.
  if (!others.length) return app !== 'camera' && offer.can.includes('power') ? { power: true } : {};
  const set: Settings = {};
  for (const field of Object.keys(settable[app])) {
    const [first, ...more] = others.filter(other => other.offer.can.includes(field)).map(other => other.set[field]);
    if (first !== undefined && more.every(value => value === first) && takes(offer, field, first)) set[field] = first;
  }
  return tidy(app, set);
}

/** What usually belongs at the other edge of Shabbat and holidays: the same devices, turned the other way. */
export function returning(draft: Draft): Draft {
  const { rest, actions } = draft;
  const flipped = (set: Settings) =>
    Object.fromEntries(
      Object.entries(set).map(([field, value]) => [field, value === true ? false : value === false || value]),
    );
  return {
    ...draft,
    title: '',
    rest: { ...rest, edge: rest.edge === 'before' ? 'after' : 'before', minutes: Math.max(rest.minutes, 60) },
    actions: actions.map(({ app, targets }) => ({
      app,
      targets: targets.map(({ device, set }) => ({ device, set: tidy(app, flipped(set)) })),
    })),
  };
}

const only = (set: Settings, ...fields: string[]) => Object.keys(set).every(field => fields.includes(field));
/** The one thing that a schedule of an application does: the same for all its devices. */
function single({ only: conditions, actions }: Draft) {
  const [action, ...more] = actions;
  const [target] = action?.targets ?? [];
  if (!action || !target || more.length || conditions.length || !alike(action.targets)) return null;
  return { app: action.app, set: target.set, alone: action.targets.length === 1 };
}
/** Whether the application itself can turn the device off at another hour, in the same schedule. */
export function endable(draft: Draft): boolean {
  const action = single(draft);
  if (!action || draft.repeat !== 'days') return false;
  const { app, set, alone } = action;
  if (app === 'climate') return set.power === true;
  if (app === 'lighting') return set.main_power === true || set.ambient_power === true;
  return app === 'switcher' && set.power === true && set.minutes === undefined && alone;
}
/** The application that can keep this by itself, or null when it is a rule of the home. */
export function keeper(draft: Draft): RuleApp | null {
  const action = single(draft);
  if (!action || !['days', 'date'].includes(draft.repeat)) return null;
  const { app, set, alone } = action;
  if (app === 'climate') return typeof set.power === 'boolean' ? app : null;
  if (app === 'lighting') return app;
  if (app === 'switcher') return endable(draft) && draft.end ? app : null;
  if (app !== 'aircare' || !alone || typeof set.power !== 'boolean') return null;
  return only(set, 'power', 'mode', 'favoriteLevel', 'fanLevel') ? app : null;
}

export type Problem = string;
/** What is still missing, in the order of the screen. */
export function missing(draft: Draft, today: string, name: Named): Problem | null {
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
  if (actions.some(({ targets }) => !targets.length)) return 'בחרו מכשיר לכל פעולה';
  const steps = actions.flatMap(({ app, targets }) => targets.map(target => ({ app, ...target })));
  const names = (some: typeof steps) => some.map(({ app, device }) => name(app, device)).join(', ');
  const silent = steps.filter(({ joining }) => joining);
  if (silent.length) return `עדיין לא התקבלה תשובה מ: ${names(silent)}. המתינו לה, או הסירו מהתזמון.`;
  const idle = steps.filter(({ set }) => !Object.keys(set).length);
  if (idle.length === steps.length) return 'בחרו מה לבצע';
  if (idle.length) return `לא נבחר מה לבצע ב: ${names(idle)}. בחרו הגדרה, או הסירו מהתזמון.`;
  if (steps.some(({ app, set }) => app === 'switcher' && set.power === undefined)) return 'בחרו הדלקה או כיבוי למתג';
  if (endable(draft) && end === time) return 'שעת הכיבוי צריכה להיות שונה משעת ההפעלה';
  if (!keeper(draft) && steps.length > limits.steps) return `אפשר לבחור עד ${limits.steps} מכשירים בכלל אחד`;
  return null;
}

const whenOf = ({ repeat, time, date, days }: Draft): Moment => (repeat === 'date' ? { time, date } : { time, days });
const stepsOf = ({ actions }: Draft, name: Named): Step[] =>
  actions.flatMap(({ app, targets }) =>
    targets.map(({ device, set }) => ({ app, device, name: name(app, device), set })),
  );
const titleOf = (draft: Draft, name: Named) => draft.title.trim() || suggestedTitle(stepsOf(draft, name));

export function scheduleOf(draft: Draft, name: Named): ScheduleValue {
  const { targets } = draft.actions[0]!;
  return {
    title: titleOf(draft, name),
    devices: targets.map(({ device }) => device),
    enabled: draft.enabled,
    when: whenOf(draft),
    ...(draft.end && endable(draft) && { end: draft.end }),
    set: targets[0]!.set,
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

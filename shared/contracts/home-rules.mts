import {
  dateOf,
  dayOf,
  places,
  restMoments,
  type Place,
  type RestDays,
  type RestTrigger,
  type WorkdaysCondition,
} from './rest-days.mts';

/**
 * A rule of the home: when, only if, and what to do. The page writes it, the Platform carries it out and the Hub
 * moves the devices, so the three share this file. No browser globals and no I/O.
 *
 * An action at an hour that an application can keep by itself is saved in that application and is not a rule here.
 */
export const ruleApps = ['climate', 'lighting', 'aircare', 'switcher', 'camera', 'dreame'] as const;
export type RuleApp = (typeof ruleApps)[number];
export type Value = boolean | number | string;
export type DeviceRef = { app: RuleApp; device: string; /** As it was called when the rule was saved. */ name: string };
export type Operator = 'is' | 'above' | 'below';
export type Reading = DeviceRef & { field: string; op: Operator; value: Value };
/** Days are bits, Sunday first. */
export type TimeTrigger = { kind: 'time'; time: string } & ({ days: number } | { date: string });
/** Something that a device reports and that holds for some minutes. */
export type StateTrigger = { kind: 'state'; minutes: number } & Reading;
export type Trigger = TimeTrigger | RestTrigger | StateTrigger;
export type Condition = ({ kind: 'state' } & Reading) | { kind: 'hours'; from: string; to: string } | WorkdaysCondition;
export type Step = DeviceRef & { set: Record<string, Value> };
export type HomeRule = { name: string; enabled: boolean; when: Trigger; only: Condition[]; do: Step[] };

export const limits = { rules: 100, conditions: 4, steps: 24, minutes: 120, sunset: { min: 30, max: 720 } } as const;

type Kind =
  { kind: 'flag' } | { kind: 'number'; min: number; max: number } | { kind: 'choice'; values: readonly Value[] };
const flag: Kind = { kind: 'flag' };
const number = (min: number, max: number): Kind => ({ kind: 'number', min, max });
const choice = (...values: Value[]): Kind => ({ kind: 'choice', values });
const upTo = (last: number, first = 0) => choice(...Array.from({ length: last - first + 1 }, (_, i) => first + i));

/** What a step may set. Which of these one device has is known only at home, from the device itself. */
export const settable: Record<RuleApp, Record<string, Kind>> = {
  climate: {
    power: flag,
    mode: upTo(4),
    temperature: number(16, 30),
    fan: upTo(5),
    vertical: upTo(11),
    horizontal: upTo(6),
    quiet: flag,
    turbo: flag,
    sleep: flag,
    energy: flag,
    display: flag,
  },
  lighting: {
    main_power: flag,
    main_brightness: number(1, 100),
    main_brightness_step: choice(-10, -5, 5, 10),
    ambient_brightness_step: choice(-10, -5, 5, 10),
    main_kelvin_step: choice(-10, -5, 5, 10),
    ambient_kelvin_step: choice(-10, -5, 5, 10),
    main_kelvin: number(2700, 6500),
    ambient_power: flag,
    ambient_brightness: number(1, 100),
    ambient_kelvin: number(2700, 6500),
  },
  aircare: {
    power: flag,
    mode: upTo(3),
    favoriteLevel: number(0, 11),
    fanLevel: upTo(3, 1),
    anion: flag,
    sound: flag,
    childLock: flag,
    brightness: upTo(2),
  },
  switcher: { power: flag, minutes: number(1, 180) },
  camera: {
    power: flag,
    surveillance: flag,
    motionTracking: flag,
    humanTracking: flag,
    detectPeople: flag,
    detectMotion: flag,
    detectPets: flag,
    detectCrying: flag,
    detectSound: flag,
    // Cameras number these three differently, so a rule keeps the name that the camera gives to the choice.
    detectionSensitivity: choice('low', 'medium', 'high'),
    alarmInterval: number(1, 30),
    nightShot: choice('off', 'on', 'automatic'),
    lowLightColor: flag,
    wideDynamicRange: flag,
    dualHDR: flag,
    hdrMode: choice('off', 'on', 'automatic'),
    indicatorLight: flag,
    timeWatermark: flag,
    aiFrame: flag,
    speakerMute: flag,
    speakerVolume: number(0, 100),
  },
  dreame: { run: choice('start', 'pause', 'resume', 'dock', 'stop'), childLock: flag },
};

/** What a rule may ask about a device. A camera answers only when it is asked over the network, so it is not here. */
export const readable: Record<RuleApp, Record<string, Kind>> = {
  climate: { power: flag, room: number(-20, 60), mode: upTo(4) },
  lighting: { main_power: flag, ambient_power: flag },
  aircare: {
    power: flag,
    filterRemaining: number(0, 100),
    filterDays: number(0, 1000),
    fault: number(0, 255),
    pm25: number(0, 1000),
    temperature: number(-30, 60),
    humidity: number(0, 100),
  },
  switcher: { power: flag, watts: number(0, 10000) },
  camera: {},
  dreame: { phase: choice('cleaning', 'paused', 'returning', 'docked', 'idle', 'error'), battery: number(0, 100) },
};

const identities: Record<RuleApp, RegExp> = {
  climate: /^[a-f0-9]{12}$/,
  lighting: /^[A-Za-z0-9_:-]{1,96}$/,
  aircare: /^[a-f0-9]{8}$/,
  switcher: /^[A-Za-z0-9_-]{1,96}$/,
  camera: /^[a-f0-9]{24}$/,
  dreame: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/,
};
export const isRuleApp = (value: unknown): value is RuleApp => ruleApps.some(app => app === value);
export const isDevice = (app: RuleApp, id: unknown): id is string => typeof id === 'string' && identities[app].test(id);

type Raw = Record<string, unknown>;
const invalid = (): never => {
  throw new Error('Invalid home rule');
};
const own = (of: Record<string, Kind>, key: string) => (Object.hasOwn(of, key) ? of[key]! : invalid());
function object(value: unknown, keys: readonly string[], optional: readonly string[] = []): Raw {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const known = [...keys, ...optional];
  return Object.keys(value).every(key => known.includes(key)) && keys.every(key => Object.hasOwn(value, key))
    ? (value as Raw)
    : invalid();
}
const integer = (value: unknown, min: number, max: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : invalid();
const clock = (value: unknown): string =>
  typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : invalid();
function title(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= 80 && !/[\u0000-\u001f\u007f]/.test(name) ? name : invalid();
}
function calendarDate(value: unknown): string {
  if (typeof value !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(value)) return invalid();
  const day = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value) ? value : invalid();
}
export function accepts(kind: Kind, value: unknown): value is Value {
  if (kind.kind === 'flag') return typeof value === 'boolean';
  if (kind.kind === 'choice') return kind.values.some(choice => choice === value);
  return typeof value === 'number' && Number.isInteger(value) && value >= kind.min && value <= kind.max;
}
function reference({ app, device, name }: Raw): DeviceRef {
  return isRuleApp(app) && isDevice(app, device) ? { app, device, name: title(name) } : invalid();
}
function reading(raw: Raw): Reading {
  const of = reference(raw);
  const field = typeof raw.field === 'string' ? raw.field : invalid();
  const kind = own(readable[of.app], field);
  const { op, value } = raw;
  if (kind.kind === 'number' ? op !== 'above' && op !== 'below' : op !== 'is') return invalid();
  return accepts(kind, value) ? { ...of, field, op: op as Operator, value } : invalid();
}
const readingKeys = ['kind', 'app', 'device', 'name', 'field', 'op', 'value'];

function restDays({ of, whole, place }: Raw): RestDays {
  if (of !== 'all' && of !== 'shabbat' && of !== 'holidays') return invalid();
  // Only a holiday has days between its first and its last.
  if (typeof whole !== 'boolean' || (whole && of === 'shabbat')) return invalid();
  if (typeof place !== 'string' || !Object.hasOwn(places, place)) return invalid();
  return { of, whole, place: place as Place };
}
const fromSunset = (minutes: unknown) => integer(minutes, limits.sunset.min, limits.sunset.max);
function trigger(input: unknown): Trigger {
  const kind = (input as Raw | null)?.kind;
  if (kind === 'state') {
    const raw = object(input, [...readingKeys, 'minutes']);
    return { kind, minutes: integer(raw.minutes, 0, limits.minutes), ...reading(raw) };
  }
  if (kind === 'rest') {
    const raw = object(input, ['kind', 'edge', 'minutes', 'of', 'whole', 'place']);
    const { edge } = raw;
    if (edge !== 'before' && edge !== 'after') return invalid();
    return { kind, edge, minutes: fromSunset(raw.minutes), ...restDays(raw) };
  }
  if (kind !== 'time') return invalid();
  const raw = object(input, ['kind', 'time'], ['days', 'date']);
  const time = clock(raw.time);
  if ('days' in raw === 'date' in raw) return invalid();
  return 'date' in raw ? { kind, time, date: calendarDate(raw.date) } : { kind, time, days: integer(raw.days, 1, 127) };
}
function condition(input: unknown): Condition {
  const named = (input as Raw | null)?.kind;
  if (named === 'state') return { kind: named, ...reading(object(input, readingKeys)) };
  if (named === 'workdays') {
    const raw = object(input, ['kind', 'before', 'after', 'of', 'whole', 'place']);
    return { kind: named, before: fromSunset(raw.before), after: fromSunset(raw.after), ...restDays(raw) };
  }
  const { kind, from, to } = object(input, ['kind', 'from', 'to']);
  return kind === 'hours' && from !== to ? { kind, from: clock(from), to: clock(to) } : invalid();
}
function step(input: unknown): Step {
  const raw = object(input, ['app', 'device', 'name', 'set']);
  const of = reference(raw);
  const set = object(raw.set, [], Object.keys(settable[of.app])) as Record<string, Value>;
  const fields = Object.entries(set);
  if (!fields.length || !fields.every(([field, value]) => accepts(settable[of.app][field]!, value))) return invalid();
  // A device that is turned off takes nothing else, and only a switch that is turned on counts minutes.
  if (of.app === 'lighting' && fields.length > 1 && fields.some(([field]) => field.endsWith('_step'))) return invalid();
  if (set.power === false && fields.length > 1) return invalid();
  if (of.app === 'switcher' && set.power === undefined) return invalid();
  for (const channel of ['main', 'ambient'])
    if (set[channel + '_power'] === false && fields.filter(([field]) => field.startsWith(channel)).length > 1)
      return invalid();
  return { ...of, set };
}
/** The one check of a rule, for what the page sends and for what the cloud keeps. */
export function homeRule(input: unknown): HomeRule {
  const raw = object(input, ['name', 'enabled', 'when', 'only', 'do']);
  if (typeof raw.enabled !== 'boolean' || !Array.isArray(raw.only) || !Array.isArray(raw.do)) return invalid();
  if (raw.only.length > limits.conditions || !raw.do.length || raw.do.length > limits.steps) return invalid();
  const steps = raw.do.map(step);
  if (new Set(steps.map(({ app, device }) => app + device)).size !== steps.length) return invalid();
  return {
    name: title(raw.name),
    enabled: raw.enabled,
    when: trigger(raw.when),
    only: raw.only.map(condition),
    do: steps,
  };
}

/** Null while the device does not tell. */
export function holds({ op, value }: Pick<Reading, 'op' | 'value'>, now: unknown): boolean | null {
  if (now === undefined || now === null) return null;
  if (op === 'is') return now === value;
  if (typeof now !== 'number' || typeof value !== 'number') return null;
  return op === 'above' ? now >= value : now <= value;
}

const wall = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jerusalem',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/** What the clock and the calendar on the wall show at a moment. */
export function civil(at: number) {
  const part = Object.fromEntries(wall.formatToParts(at).map(({ type, value }) => [type, value]));
  const date = `${part.year}-${part.month}-${part.day}`;
  return { date, time: `${part.hour}:${part.minute}`, weekday: new Date(date + 'T00:00:00Z').getUTCDay() };
}
/** The first moment at which the wall shows this date and hour, or null in the hour that spring leaves out. */
export function moment(date: string, time: string): number | null {
  const plain = Date.parse(`${date}T${time}:00Z`);
  for (const offset of [3, 2]) {
    const at = plain - offset * 3_600_000;
    const shown = civil(at);
    if (shown.date === date && shown.time === time) return at;
  }
  return null;
}
export const inHours = ({ from, to }: { from: string; to: string }, time: string) =>
  from < to ? time >= from && time < to : time >= from || time < to;
export const dateAfter = (date: string, days: number) => dateOf(dayOf(date) + days);

/** The next moment of a rule that the clock or the calendar decides, from the given moment on. */
export function nextTime(when: TimeTrigger | RestTrigger, from: number): number | null {
  if (when.kind === 'rest') return restMoments(when, from).next().value?.at ?? null;
  const today = civil(from).date;
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = 'date' in when ? when.date : dateAfter(today, ahead);
    const matches = 'date' in when || when.days & (1 << new Date(date + 'T00:00:00Z').getUTCDay());
    const at = matches ? moment(date, when.time) : null;
    if (at !== null && at >= from) return at;
    if ('date' in when) return null;
  }
  return null;
}

/**
 * Shabbat and the holidays as they are kept in Israel, and the sunset between the days. All of it is counted here,
 * from the rules of the Hebrew calendar and the place of the sun, so it needs no network and never runs out.
 */

/** Days since the beginning of 1970, so that a day has no hour and no zone. */
type Day = number;
const dayMs = 86_400_000;
export const dayOf = (date: string): Day => Date.parse(date + 'T00:00:00Z') / dayMs;
export const dateOf = (day: Day): string => new Date(day * dayMs).toISOString().slice(0, 10);

/** The first of Tishrei, by the mean new moon and the four postponements. */
function newYear(year: number): Day {
  const elapsed = (of: number) => {
    const months = Math.floor((235 * of - 234) / 19);
    const day = 29 * months + Math.floor((12084 + 13753 * months) / 25920);
    return (3 * (day + 1)) % 7 < 3 ? day + 1 : day;
  };
  const [before, now, after] = [elapsed(year - 1), elapsed(year), elapsed(year + 1)];
  const postponed = after - now === 356 ? 2 : now - before === 382 ? 1 : 0;
  // The count of the calendar begins 2,092,590 days before 1970.
  return now + postponed - 2_092_590;
}

export type RestDay =
  | 'shabbat'
  | 'new-year'
  | 'atonement'
  | 'sukkot'
  | 'simchat-torah'
  | 'passover'
  | 'passover-end'
  | 'shavuot'
  /** The days between the first and the last of Sukkot and of Passover. */
  | 'between';

const years = new Map<number, ReadonlyMap<Day, RestDay>>();
/** The holidays between two new years. Passover always begins 163 days before the next one. */
function holidays(year: number): ReadonlyMap<Day, RestDay> {
  let days = years.get(year);
  if (!days) {
    const first = newYear(year);
    const passover = newYear(year + 1) - 163;
    const span = (from: Day, name: RestDay): [Day, RestDay][] => Array.from({ length: 8 }, (_, i) => [from + i, name]);
    days = new Map<Day, RestDay>([
      ...span(first + 14, 'between'),
      ...span(passover, 'between').slice(0, 7),
      ...[first, first + 1].map((day): [Day, RestDay] => [day, 'new-year']),
      [first + 9, 'atonement'],
      [first + 14, 'sukkot'],
      [first + 21, 'simchat-torah'],
      [passover, 'passover'],
      [passover + 6, 'passover-end'],
      [passover + 50, 'shavuot'],
    ]);
    years.set(year, days);
  }
  return days;
}
const isShabbat = (day: Day) => (((day + 4) % 7) + 7) % 7 === 6;
/** What a day is, or undefined for a day of work. A holiday that falls on Shabbat is told by its own name. */
export function restDay(day: Day): RestDay | undefined {
  // The Hebrew year that begins in the autumn of a common year is 3761 more than it.
  const year = new Date(day * dayMs).getUTCFullYear() + 3761;
  const holiday = holidays(day < newYear(year) ? year - 1 : year).get(day);
  return isShabbat(day) && (!holiday || holiday === 'between') ? 'shabbat' : holiday;
}

/** Where the sunset is taken from: north and east, in degrees. */
export const places = {
  jerusalem: [31.778, 35.235],
  ashdod: [31.804, 34.655],
  'beer-sheva': [31.252, 34.791],
  'beit-shemesh': [31.73, 34.99],
  'beitar-illit': [31.7, 35.12],
  'bnei-brak': [32.084, 34.834],
  eilat: [29.558, 34.948],
  elad: [32.052, 34.951],
  haifa: [32.794, 34.99],
  'modiin-illit': [31.932, 35.042],
  netanya: [32.321, 34.853],
  netivot: [31.422, 34.589],
  'petah-tikva': [32.087, 34.887],
  safed: [32.966, 35.496],
  'tel-aviv': [32.087, 34.79],
  tiberias: [32.794, 35.533],
} as const;
export type Place = keyof typeof places;

const { sin, cos, tan, asin, acos, PI } = Math;
const rad = PI / 180;
/** The moment at which the upper edge of the sun goes below a level horizon, by the equations of NOAA. */
export function sunset(day: Day, place: Place): number {
  const [north, east] = places[place];
  let at = day * dayMs + 16 * 3_600_000;
  // The sun moves a little until it sets, so the first answer is counted once more from itself.
  for (let round = 0; round < 3; round++) {
    const t = (at / dayMs - 10957.5) / 36525;
    const longitude = (280.46646 + t * 36000.76983) * rad;
    const anomaly = (357.52911 + t * 35999.05029) * rad;
    const eccentricity = 0.016708634 - t * 0.000042037;
    const centre = 1.914602 * sin(anomaly) + 0.019993 * sin(2 * anomaly) + 0.000289 * sin(3 * anomaly);
    const node = (125.04 - 1934.136 * t) * rad;
    const apparent = longitude + (centre - 0.00569 - 0.00478 * sin(node)) * rad;
    const tilt = (23.439291 - 0.0130042 * t + 0.00256 * cos(node)) * rad;
    const declination = asin(sin(tilt) * sin(apparent));
    const y = tan(tilt / 2) ** 2;
    const equation =
      y * sin(2 * longitude) -
      2 * eccentricity * sin(anomaly) +
      4 * eccentricity * y * sin(anomaly) * cos(2 * longitude) -
      0.5 * y * y * sin(4 * longitude) -
      1.25 * eccentricity * eccentricity * sin(2 * anomaly);
    const hour = acos(cos(90.833 * rad) / (cos(north * rad) * cos(declination)) - tan(north * rad) * tan(declination));
    const minutes = 720 + 4 * ((hour - equation) / rad - east);
    at = day * dayMs + minutes * 60_000;
  }
  return at;
}

/** Which days of rest are meant, and where the sunset is taken from. */
export type RestDays = {
  of: 'all' | 'shabbat' | 'holidays';
  /** Whether Sukkot and Passover are one, with the days between their holidays. */
  whole: boolean;
  place: Place;
};
/**
 * Days of rest that follow one another are one: nothing happens between a holiday and the Shabbat beside it. Tells the
 * first and the last day of each run, from the one that a day belongs to on.
 */
function* restRuns({ of, whole }: RestDays, from: Day): Generator<[first: Day, last: Day]> {
  const rests = (day: Day) => {
    const kind = restDay(day);
    return kind !== undefined && (whole || kind !== 'between');
  };
  // A holiday on Shabbat is both.
  const chosen = (day: Day) =>
    of === 'all' || (of === 'shabbat' ? isShabbat(day) : !['shabbat', 'between'].includes(restDay(day)!));
  let day = from;
  while (rests(day)) day--;
  for (;;) {
    while (!rests(day)) day++;
    const first = day;
    let wanted = false;
    for (; rests(day); day++) wanted ||= chosen(day);
    if (wanted) yield [first, day - 1];
  }
}
/** Half a day after the sunset may already be the next date. */
const runsAround = (days: RestDays, at: number) => restRuns(days, Math.floor(at / dayMs) - 2);

/** Before Shabbat and holidays begin, or after they are over, by the sunset. */
export type RestTrigger = {
  kind: 'rest';
  edge: 'before' | 'after';
  /** How long before or after the sunset. */
  minutes: number;
} & RestDays;
export type RestMoment = {
  at: number;
  /** The first day of rest that follows, or the last one that is over. */
  day: RestDay;
};
/** The moments of a rule, from the given one on. */
export function* restMoments(when: RestTrigger, from: number): Generator<RestMoment> {
  const { edge, minutes, place } = when;
  for (const [first, last] of runsAround(when, from)) {
    const at =
      edge === 'before'
        ? Math.floor(sunset(first - 1, place) / 60_000 - minutes) * 60_000
        : Math.ceil(sunset(last, place) / 60_000 + minutes) * 60_000;
    if (at >= from) yield { at, day: restDay(edge === 'before' ? first : last)! };
  }
}

/** Not on Shabbat and holidays, with some time before they begin and after they are over. */
export type WorkdaysCondition = { kind: 'workdays'; before: number; after: number } & RestDays;
export function isWorkday(condition: WorkdaysCondition, at: number): boolean {
  const { before, after, place } = condition;
  for (const [first, last] of runsAround(condition, at))
    if (sunset(last, place) + after * 60_000 > at) return sunset(first - 1, place) - before * 60_000 > at;
  return true;
}

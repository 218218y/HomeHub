// What a fast video is made of: which hours, how long, and which moments of them it shows. The page and the service
// use the same rules.
import { localInstants, localParts } from './public/archive-timeline-model.js';

/** How long a fast video may play, in seconds. */
export const fastVideoLengths = [15, 30, 60];
export const picturesPerSecond = 15;
/** A camera records a whole picture only every few seconds, so closer moments would repeat it. */
const closestPictures = 4;
export const shortestHours = 10 * 60;
export const longestHours = 7 * 24 * 60 * 60;
/** For one camera. A finished video is never deleted to make room for the next one. */
export const mostVideos = 200;
export const mostPlans = 10;
/** A plan that missed its time, because the computer was off, still makes the videos of these last days. */
const missedDays = 3;
const day = 24 * 60 * 60;

export interface FastVideoHours {
  from: number;
  to: number;
  length: number;
}
/** Hours that repeat. The days are numbered from Monday, and hours that pass midnight belong to the day they begin. */
export interface FastVideoPlan {
  days: number[];
  from: string;
  to: string;
  length: number;
}
export type FastVideoState = 'scheduled' | 'waiting' | 'working' | 'ready' | 'failed';
export interface FastVideoView extends FastVideoHours {
  id: string;
  state: FastVideoState;
  /** Made by a plan and not by hand. */
  planned: boolean;
  /** How much of the hours was read, from 0 to 1. */
  progress: number;
  /** How long it plays. Hours without a recording make it shorter. */
  seconds: number;
  bytes: number;
  problem?: string;
}
export interface FastVideoReport {
  videos: FastVideoView[];
  plans: (FastVideoPlan & { id: string })[];
}

const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function validHours(value: FastVideoHours, now: number) {
  const { from, to, length } = value;
  return (
    whole(from) &&
    whole(to) &&
    fastVideoLengths.includes(length) &&
    to - from >= shortestHours &&
    to - from <= longestHours &&
    from > now - 90 * day &&
    from < now + 30 * day
  );
}

export function validPlan({ days, from, to, length }: FastVideoPlan) {
  if (
    !Array.isArray(days) ||
    !days.length ||
    days.some((item, i) => !whole(item) || item < 0 || item > 6 || days.indexOf(item) !== i) ||
    ![from, to].every(value => typeof value === 'string' && clockTime.test(value)) ||
    !fastVideoLengths.includes(length)
  )
    return false;
  return planSeconds(from, to) >= shortestHours;
}

/** How long the hours of a plan last. Equal hours are a whole day. */
export function planSeconds(from: string, to: string) {
  const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  return ((minutes(to) - minutes(from) + 24 * 60) % (24 * 60) || 24 * 60) * 60;
}

export const pictureCount = (seconds: number, length: number) =>
  Math.min(length * picturesPerSecond, Math.floor(seconds / closestPictures));

/** The middles of equal parts of the hours, in epoch seconds. */
export function pictureMoments({ from, to, length }: FastVideoHours) {
  const count = pictureCount(to - from, length);
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, i) => from + (i + 0.5) * step);
}

/** An hour that the clock skips in spring is read as the first one after it. */
const instant = (date: string, time: string) => localInstants(date, time)[0] ?? localInstants(date, '03:00')[0]!;
const nextDate = (date: string) => new Date(Date.parse(date + 'T12:00Z') + day * 1000).toISOString().slice(0, 10);

/** The hours of a plan that ended after `after` and not later than `now`, the earliest first. */
export function endedHours(plan: FastVideoPlan, after: number, now: number) {
  const since = Math.max(after, now - missedDays * day);
  const found: { from: number; to: number }[] = [];
  let { date } = localParts(since - 2 * day);
  const { date: today } = localParts(now);
  for (; date <= today; date = nextDate(date)) {
    if (!plan.days.includes((new Date(date + 'T12:00Z').getUTCDay() + 6) % 7)) continue;
    const from = instant(date, plan.from);
    const to = instant(plan.to > plan.from ? date : nextDate(date), plan.to);
    if (to > since && to <= now && to - from >= shortestHours) found.push({ from, to });
  }
  return found;
}

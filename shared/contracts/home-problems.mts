/**
 * What went wrong in the home and who should know of it. The Platform of every computer keeps the list and the page
 * puts it in words, so the two share this file. No browser globals and no I/O.
 */
export type ProblemKind =
  /** A schedule or a rule that was not carried out as it was asked. It waits until somebody reads it. */
  | 'schedule'
  /** Something that is not in order. It is news only while it lasts. */
  | 'condition'
  /** A fault of the software that was contained. It is kept for whoever repairs it, and alarms nobody. */
  | 'fault';
export type ProblemStep = { app: string; name: string; code: string };
export type Problem = {
  /** What makes it the same problem when it happens again. */
  key: string;
  kind: ProblemKind;
  code: string;
  /** The application, or a part of the Platform. */
  app: string;
  /** The name of the schedule, or the action that failed. Empty when the code says everything. */
  title: string;
  /** The devices that did not do what they were told. */
  steps: ProblemStep[];
  /** Seconds, where the code speaks of an amount. */
  amount?: number;
  first: number;
  last: number;
  count: number;
  /** Whether it is still so, or a schedule that has not worked since. */
  open: boolean;
  seen: boolean;
  /** Grows with every change that is news, so that reading the list marks only what was in it. */
  mark: number;
};
export type Problems = { apiVersion: 1; now: number; mark: number; problems: Problem[] };

export const needsAttention = ({ kind, open, seen }: Problem) =>
  !seen && (kind === 'schedule' || (kind === 'condition' && open));

const kinds: readonly unknown[] = ['schedule', 'condition', 'fault'];
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length <= limit;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const step = (value: unknown) =>
  object(value) &&
  text(value.app, 32) &&
  text(value.name, 80) &&
  text(value.code, 64) &&
  Object.keys(value).length === 3;

export function isProblem(value: unknown): value is Problem {
  return (
    object(value) &&
    text(value.key, 300) &&
    kinds.includes(value.kind) &&
    text(value.code, 64) &&
    text(value.app, 32) &&
    text(value.title, 160) &&
    Array.isArray(value.steps) &&
    value.steps.length <= 24 &&
    value.steps.every(step) &&
    (value.amount === undefined || count(value.amount)) &&
    [value.first, value.last, value.count, value.mark].every(count) &&
    typeof value.open === 'boolean' &&
    typeof value.seen === 'boolean'
  );
}

import { readJson } from '../../shared/ui/bounded-json.js';
import type { HomeRule, RuleApp, Step, Value } from '../../shared/contracts/home-rules.mts';
import type { HomeSchedule, ScheduleChange, ScheduleResult } from './home-schedule-contract.mts';

// The schedules and rules of the home, at one address on this computer and through the site alike.

export type StoredRule = { id: string; revision: number; value: HomeRule };
export type RuleDevice = {
  id: string;
  name: string;
  online: boolean | null;
  values: Record<string, Value>;
  can: string[];
};
export type RuleRun = {
  rule: string;
  name: string;
  state: 'running' | 'done' | 'skipped' | 'unreachable';
  steps: Step[];
  outcomes: string[] | null;
  /** As the clock on the wall showed it. */
  /** Milliseconds since 1970. */
  at: number;
  place: 'this' | 'home' | 'other';
};
/** A setting of a camera, and the values that this camera offers. None are named where any value will do. */
export type CameraField = { field: string; value?: Value; choices: Value[] };

const base = '/api/v1/home-rules';
const headers = { 'x-homehub-client': 'home' };
async function ask<T>(path: string, timeout: number, signal?: AbortSignal, body?: unknown): Promise<T> {
  const limit = AbortSignal.timeout(timeout);
  const until = signal ? AbortSignal.any([signal, limit]) : limit;
  const response = await fetch(base + path, {
    redirect: 'error',
    cache: 'no-store',
    signal: until,
    headers,
    ...(body !== undefined && {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (response.ok) return readJson(response, until, 1024 * 1024) as Promise<T>;
  await response.body?.cancel();
  throw new Error('Unavailable');
}

export const readRules = (signal: AbortSignal) => ask<{ connected: boolean; rules: StoredRule[] }>('', 10_000, signal);
export const readRuns = (signal: AbortSignal) => ask<RuleRun[]>('/runs', 15_000, signal);
export const readSchedules = (app: RuleApp, signal: AbortSignal) =>
  ask<HomeSchedule[]>(`/${app}/schedules`, 20_000, signal);
export const readDevices = (app: RuleApp, signal: AbortSignal) => ask<RuleDevice[]>(`/${app}/devices`, 12_000, signal);
export const readCamera = (key: string, signal: AbortSignal) =>
  ask<CameraField[] | null>(`/camera/settings/${key}`, 25_000, signal);
export const changeSchedule = (app: RuleApp, change: ScheduleChange) =>
  ask<ScheduleResult>(`/${app}/schedules`, 35_000, undefined, change);
export const changeRule = (id: string, revision: number, value: HomeRule | null) =>
  ask<{ result: 'saved' | 'conflict' | 'unavailable' | 'full' }>('/' + id, 25_000, undefined, { revision, value });
export const runRule = (id: string) =>
  ask<{ result: 'done' | 'missing'; outcomes?: string[] }>(`/${id}/run`, 75_000, undefined, {});

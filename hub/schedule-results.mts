import { askNative, object, rows, text, type Row } from './app-requests.mts';
import { householdSchedules, nativeSchedules } from './native-schedules.mts';
import type { HomeSchedule } from './frontend/home-schedule-contract.mts';
import type { RuleApp, TimeTrigger } from './home-rules-contract.mts';

// What became of the schedules that an application on this computer keeps by itself, for the watch of the Platform.
// Every application has its own words for an outcome; here they are those of the rules.

type Result = { id: string; title: string; unit: string; device: string; at: number; code: string | null };
const codes: Record<string, string | null> = {
  ...{ verified: null, accepted: null },
  ...{ unverified: 'unconfirmed', partial: 'unconfirmed', unknown: 'unconfirmed', clean_reverted: 'unconfirmed' },
  ...{ failed: 'rejected', busy: 'rejected', channel_off: 'rejected', rejected: 'rejected' },
  ...{ conflict: 'conflict', unsupported: 'unsupported', offline: 'unreachable', missed: 'missed' },
  superseded: 'superseded',
};
/** What a command may still change, because its outcome was not written yet. */
const unfinished = 120_000;

/** Null for what is not an outcome: a schedule that was skipped, changed meanwhile, or left to another computer. */
function result(row: Row, name: string): Result[] {
  const status = row.status === 'canceled' && row.unreached === true ? 'offline' : text(row.status);
  // The timer that turns a unit off is a promise as well, though it is not a schedule.
  const id = text(row.schedule) || (row.timer === true ? 'timer ' + text(row.device) : '');
  const code = Object.hasOwn(codes, status) ? codes[status]! : undefined;
  if (!id || code === undefined || typeof row.time !== 'number') return [];
  return [
    {
      id,
      title: text(row.name).slice(0, 160),
      unit: text(row.device),
      device: name,
      at: Math.round(row.time * 1000),
      code,
    },
  ];
}

const nextDay = (days: number) => ((days << 1) & 127) | (days >> 6);
/** The hours at which a schedule acts: its beginning, and the end of one that has both. */
function hours({ when, end }: HomeSchedule): TimeTrigger[] {
  if (!when) return [];
  const start = { kind: 'time' as const, ...when };
  if (!end || !('days' in start)) return [start];
  return [start, { kind: 'time', time: end, days: end < start.time ? nextDay(start.days) : start.days }];
}
const due = ({ enabled, when, note }: HomeSchedule) => enabled && when !== null && !note;

/** The results, and the schedules that all the computers of the home have. */
export async function scheduleResults(app: RuleApp, origin: string, signal: AbortSignal) {
  if (app === 'climate' || app === 'lighting') {
    const [view, list, schedules] = await Promise.all([
      askNative(app, origin, app === 'climate' ? '/api/overview' : '/api/lighting/overview', signal),
      app === 'climate' ? askNative(app, origin, '/api/schedules/history', signal) : null,
      householdSchedules(app, origin, signal),
    ]);
    const { devices, history, name } = object(view) ? view : {};
    const names = new Map(rows(devices).map(({ id, name }) => [id, text(name)]));
    const called = (unit: unknown) => (app === 'climate' ? names.get(unit) || 'מזגן' : text(name) || 'המנורה');
    return {
      results: rows(list ?? history).flatMap(row => result(row, called(row.device))),
      expected: schedules.flatMap(({ schedule, shared }) => {
        const { id, title, version } = schedule;
        const units = schedule.devices.map(unit => ({ unit, device: called(unit) }));
        return shared && due(schedule) ? [{ id, title, version, devices: units, when: hours(schedule) }] : [];
      }),
    };
  }
  if (app !== 'aircare') return null;
  const [list, view, schedules] = await Promise.all([
    askNative(app, origin, '/api/schedules', signal),
    askNative(app, origin, '/api/devices', signal),
    nativeSchedules(app, origin, signal),
  ]);
  const devices = new Map(rows(object(view) && view.devices).map(({ id, name }) => [id, text(name)]));
  const name = (device: unknown) => devices.get(device) || 'מטהר האוויר';
  const last = new Map(
    rows(object(list) && list.schedules).map(row => [text(row.id), object(row.last) ? row.last : {}]),
  );
  return {
    results: schedules.flatMap(({ id, title, devices: [device] }): Result[] => {
      const { at, outcome } = last.get(id) ?? {};
      const code = Object.hasOwn(codes, text(outcome)) ? codes[text(outcome)]! : undefined;
      if (typeof at !== 'number' || code === undefined || (outcome === 'unknown' && Date.now() - at < unfinished))
        return [];
      return [{ id, title, unit: text(device), device: name(device), at: Math.round(at), code }];
    }),
    expected: schedules.filter(due).map(schedule => {
      const { id, title, version } = schedule;
      const { at } = last.get(id) ?? {};
      const units = schedule.devices.map(unit => ({ unit, device: name(unit) }));
      return { id, title, version, devices: units, when: hours(schedule), last: typeof at === 'number' ? at : null };
    }),
  };
}

import { askNative, object, rows, text, type Row } from './app-requests.mts';
import { nativeSchedules } from './native-schedules.mts';
import type { RuleApp } from './home-rules-contract.mts';

// What became of the schedules that an application on this computer keeps by itself, for the watch of the Platform.
// Every application has its own words for an outcome; here they are those of the rules.

type Result = { id: string; title: string; device: string; at: number; code: string | null };
const codes: Record<string, string | null> = {
  ...{ verified: null, accepted: null },
  ...{ unverified: 'unconfirmed', partial: 'unconfirmed', unknown: 'unconfirmed', clean_reverted: 'unconfirmed' },
  ...{ failed: 'rejected', busy: 'rejected', channel_off: 'rejected', rejected: 'rejected' },
  ...{ conflict: 'conflict', unsupported: 'unsupported', offline: 'unreachable', missed: 'missed' },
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
  return [{ id, title: text(row.name).slice(0, 160), device: name, at: Math.round(row.time * 1000), code }];
}

/** The results, and the schedules whose every occurrence leaves one in the cloud. */
export async function scheduleResults(app: RuleApp, origin: string, signal: AbortSignal) {
  if (app === 'climate') {
    const [list, view] = await Promise.all([
      askNative(app, origin, '/api/schedules/history', signal),
      askNative(app, origin, '/api/overview', signal),
    ]);
    const names = new Map(rows(object(view) && view.devices).map(({ id, name }) => [id, text(name)]));
    return { results: rows(list).flatMap(row => result(row, names.get(row.device) || 'מזגן')), expected: [] };
  }
  if (app === 'lighting') {
    const view = await askNative(app, origin, '/api/lighting/overview', signal);
    const { history, name } = object(view) ? view : {};
    return { results: rows(history).flatMap(row => result(row, text(name) || 'המנורה')), expected: [] };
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
      return [{ id, title, device: name(device), at: Math.round(at), code }];
    }),
    expected: schedules.flatMap(({ id, title, devices: [device], enabled, when, note, version }) => {
      if (!enabled || !when || note) return [];
      const { at } = last.get(id) ?? {};
      const times = { kind: 'time' as const, ...when };
      return [{ id, title, device: name(device), version, when: times, last: typeof at === 'number' ? at : null }];
    }),
  };
}

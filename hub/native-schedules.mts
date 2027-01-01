import {
  accepts,
  civil,
  isDevice,
  moment,
  nextTime,
  settable,
  type RuleApp,
  type Value,
} from './home-rules-contract.mts';
import type {
  HomeSchedule,
  Moment,
  ScheduleChange,
  ScheduleResult,
  ScheduleValue,
} from './frontend/home-schedule-contract.mts';
import { askNative, object, Refused, robotSchedules, rows, text, type Row } from './app-requests.mts';

// Reads and writes the schedules where they are kept: in the application, or in the device itself.

export type ScheduleApp = Exclude<RuleApp, 'camera'>;
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const everyDay = 127;

/** Days are numbered from Monday in the applications, and are bits from Sunday here. */
const mask = (days: unknown): number =>
  Array.isArray(days) ? days.reduce<number>((bits, day) => bits | (1 << ((Number(day) + 1) % 7)), 0) : 0;
const weekdays = (bits: number) => [0, 1, 2, 3, 4, 5, 6].filter(day => bits & (1 << ((day + 1) % 7)));
/** An hour, unless it has seconds, which are not shown and would be lost. */
const hour = (value: unknown) => {
  const written = text(value);
  const time = written.slice(0, 5);
  return clock.test(time) && ['', ':00'].includes(written.slice(5)) ? time : '';
};
function dated(value: unknown): Moment | null {
  const written = text(value);
  if (/(?:Z|[+-]\d\d:\d\d)$/.test(written)) {
    const at = Date.parse(written);
    if (!Number.isFinite(at) || at % 60_000) return null;
    const { date, time } = civil(at);
    return { date, time };
  }
  const [date = '', time] = written.split('T');
  return /^\d{4}-\d\d-\d\d$/.test(date) && hour(time) ? { date, time: hour(time) } : null;
}
const repeating = (time: unknown, days: number): Moment | null =>
  hour(time) && days ? { time: hour(time), days } : null;
const next = (value: unknown, scale = 1000) => (typeof value === 'number' && value > 0 ? value * scale : null);

/** The settings, if every one of them can be shown and written here. */
function settings(app: RuleApp, set: Row): Record<string, Value> | null {
  const kinds = settable[app];
  const known = Object.entries(set).every(
    ([field, value]) => Object.hasOwn(kinds, field) && accepts(kinds[field]!, value),
  );
  return known && Object.keys(set).length ? (set as Record<string, Value>) : null;
}
const flags = new Set(['power', 'quiet', 'turbo', 'sleep', 'energy', 'display']);
const fromClimate = (action: Row) =>
  settings(
    'climate',
    Object.fromEntries(Object.entries(action).map(([field, value]) => [field, flags.has(field) ? value !== 0 : value])),
  );
const toClimate = (set: Row) =>
  Object.fromEntries(
    Object.entries(set).map(([field, value]) => [
      field,
      typeof value === 'boolean' ? (value && field === 'quiet' ? 2 : Number(value)) : value,
    ]),
  );
function fromAircare({ power, settings: chosen }: Row) {
  if (!object(chosen)) return settings('aircare', { power });
  const { mode, field, value } = chosen;
  return settings('aircare', { power, mode, ...(typeof field === 'string' && { [field]: value }) });
}
function toAircare({ power, mode, ...level }: Record<string, Value>) {
  const [field, value] = Object.entries(level)[0] ?? [];
  return { power, ...(mode !== undefined && { settings: { mode, ...(field && { field, value }) } }) };
}

/** Climate and lighting keep their schedules in one form. */
function kept(app: 'climate' | 'lighting', row: Row, lamp = '', profiles: Row[] = []): HomeSchedule {
  const { action, kind, source, days, time, at } = row;
  const when = kind === 'once' ? dated(at) : repeating(time, mask(days));
  const end = kind === 'range' ? hour(row.end) : '';
  const paused = row.paused_until !== null && row.paused_until !== undefined;
  const set = !object(action) ? null : app === 'climate' ? fromClimate(action) : settings(app, action);
  const profile = text(profiles.find(({ id }) => id === row.profile)?.name);
  return {
    app,
    id: text(row.id),
    title: text(row.name),
    devices: app === 'climate' ? (Array.isArray(row.devices) ? row.devices.map(String) : []) : [lamp],
    enabled: row.enabled === true,
    when: kind === 'range' && !end ? null : when,
    ...(end && { end }),
    set,
    ...(profile && { profile }),
    ...(source === 'conflict' || source === 'pending'
      ? { note: source }
      : paused
        ? { note: 'paused' as const }
        : row.skipping === true && { note: 'skipping' as const }),
    next: next(row.next),
    manage: 'all',
    version: text(row.editVersion),
  };
}

function purifier(row: Row): HomeSchedule[] {
  const value = object(row.value) ? row.value : object(row.rejectedValue) ? row.rejectedValue : null;
  // A deletion on its way to the other computers has nothing more to show.
  if (!value) return [];
  const minute = Number(value.minute);
  const time = String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
  return [
    {
      app: 'aircare',
      id: text(row.id),
      title: text(value.name),
      devices: [text(value.device)],
      enabled: value.enabled === true,
      when: typeof value.date === 'string' ? { date: value.date, time } : repeating(time, Number(value.days)),
      set: fromAircare(value),
      ...((row.conflict === true || row.pending === true) && { note: row.conflict ? 'conflict' : 'pending' }),
      next: null,
      manage: 'all',
      version: Number(row.revision) + ':' + text(row.editId),
    },
  ];
}

async function switches(origin: string, signal: AbortSignal) {
  const view = await askNative('switcher', origin, '/api/devices', signal);
  const devices = rows(object(view) && view.devices).filter(({ schedules }) => schedules === true);
  const lists = await Promise.all(
    devices.map(async ({ id, alias, name, online }): Promise<HomeSchedule[]> => {
      const device = text(id);
      if (online !== true || !isDevice('switcher', device)) return [];
      // The schedules are in the switch itself, and what it answered last is enough for looking at them.
      const path = `/api/devices/${encodeURIComponent(device)}/schedules?cached=true`;
      const reply = await askNative('switcher', origin, path, signal).catch(() => null);
      return rows(object(reply) && reply.items).map(row => ({
        app: 'switcher' as const,
        id: text(row.id),
        title: text(alias) || text(name),
        devices: [device],
        enabled: row.enabled === true,
        when: typeof row.start_at === 'string' ? dated(row.start_at) : repeating(row.start, mask(row.days)),
        end: hour(row.end),
        set: { power: true },
        next: null,
        manage: row.editable === true ? 'all' : 'switch',
        version: object(reply) ? text(reply.revision) : '',
      }));
    }),
  );
  return lists.flat();
}

async function robot(origin: string, signal: AbortSignal) {
  const found = await robotSchedules(origin, signal);
  return rows(object(found?.list) && found.list.items).map((row): HomeSchedule => {
    const days = Array.isArray(row.days) ? row.days.flatMap((on: unknown, day) => (on === true ? [day] : [])) : [];
    const time = hour(row.time);
    const weekly = row.weekly === true;
    // One that does not repeat is carried out when its hour comes next, on the day that is marked, if any is.
    const once = !weekly && time ? nextTime({ kind: 'time', time, days: mask(days) || everyDay }, Date.now()) : null;
    return {
      app: 'dreame',
      id: String(row.id),
      title: found!.name,
      devices: [found!.id],
      enabled: row.enabled === true,
      when: weekly ? repeating(time, mask(days)) : once ? { date: civil(once).date, time } : null,
      set: { run: 'start' },
      next: null,
      manage: 'none',
      version: '',
    };
  });
}

/** The schedules of climate or lighting, and whether all the computers of the home have each of them. */
export async function householdSchedules(app: 'climate' | 'lighting', origin: string, signal: AbortSignal) {
  const shared = ({ source }: Row) => source === 'shared';
  if (app === 'lighting') {
    const [list, view] = await Promise.all([
      askNative(app, origin, '/api/lighting/schedules', signal),
      askNative(app, origin, '/api/lighting/overview', signal),
    ]);
    const { device, profiles } = object(view) ? view : {};
    const lamp = object(device) ? text(device.id) : '';
    return rows(list).map(row => ({ schedule: kept(app, row, lamp, rows(profiles)), shared: shared(row) }));
  }
  const list = await askNative(app, origin, '/api/schedules', signal);
  return rows(list).map(row => ({ schedule: kept(app, row), shared: shared(row) }));
}

export async function nativeSchedules(app: ScheduleApp, origin: string, signal: AbortSignal): Promise<HomeSchedule[]> {
  if (app === 'dreame') return robot(origin, signal);
  if (app === 'switcher') return switches(origin, signal);
  if (app !== 'aircare') return (await householdSchedules(app, origin, signal)).map(({ schedule }) => schedule);
  const list = await askNative(app, origin, '/api/schedules', signal);
  return rows(object(list) && list.schedules).flatMap(purifier);
}

/** The body that climate and lighting take. What this page does not show is left as it was. */
function household(
  app: 'climate' | 'lighting',
  { title, devices, enabled, when, end, set }: ScheduleValue,
  old: Row = {},
) {
  const once = 'date' in when;
  return {
    paused_until: old.paused_until ?? null,
    name: title,
    enabled,
    kind: once ? 'once' : end ? 'range' : 'weekly',
    days: once ? [] : weekdays(when.days),
    time: once ? null : when.time,
    end: once ? null : (end ?? null),
    at: once ? `${when.date}T${when.time}:00` : null,
    ...(app === 'climate' ? { devices, action: toClimate(set) } : { action: set, profile: null }),
  };
}
const householdFields = ['name', 'devices', 'action', 'profile', 'kind', 'days', 'time', 'end', 'at', 'paused_until'];

async function changeHousehold(
  app: 'climate' | 'lighting',
  origin: string,
  change: ScheduleChange,
  signal: AbortSignal,
) {
  const path = app === 'climate' ? '/api/schedules' : '/api/lighting/schedules';
  if (change.do === 'create')
    return askNative(app, origin, `${path}?mutation=${change.key}`, signal, 'POST', household(app, change.value));
  const at = `${path}/${encodeURIComponent(change.id)}?expected=${encodeURIComponent(change.version)}`;
  if (change.do === 'delete') return askNative(app, origin, at, signal, 'DELETE');
  const old = rows(await askNative(app, origin, path, signal)).find(({ id }) => id === change.id);
  if (!old) throw new Refused(404, false, 'missing');
  const { enabled } = change.do === 'enable' ? change : change.value;
  const same = Object.fromEntries(Object.entries(old).filter(([field]) => householdFields.includes(field)));
  const body = change.do === 'enable' ? { ...same, enabled } : household(app, change.value, old);
  return askNative(app, origin, at, signal, 'PATCH', body);
}

async function changePurifier(origin: string, change: ScheduleChange, signal: AbortSignal) {
  const [revision, editId = ''] = change.do === 'create' ? ['0'] : change.version.split(':');
  const send = (value: unknown) =>
    askNative('aircare', origin, '/api/schedules', signal, 'POST', {
      id: change.do === 'create' ? change.key : change.id,
      revision: Number(revision),
      editId: editId || null,
      value,
    });
  if (change.do === 'delete') return send(null);
  if (change.do === 'enable') {
    const list = await askNative('aircare', origin, '/api/schedules', signal);
    const old = rows(object(list) && list.schedules).find(({ id }) => id === change.id)?.value;
    if (!object(old)) throw new Refused(404, false, 'missing');
    return send({ ...old, enabled: change.enabled });
  }
  const { title, devices, enabled, when, set } = change.value;
  const view = await askNative('aircare', origin, '/api/devices', signal);
  const device = rows(object(view) && view.devices).find(({ id }) => id === devices[0]);
  const [hours, minutes] = when.time.split(':').map(Number);
  return send({
    device: devices[0],
    model: device?.model,
    name: title.slice(0, 64),
    minute: hours! * 60 + minutes!,
    ...('date' in when
      ? { date: when.date, days: 1 << new Date(when.date + 'T00:00:00Z').getUTCDay() }
      : { days: when.days }),
    enabled,
    ...toAircare(set),
  });
}

async function changeSwitch(origin: string, change: ScheduleChange, signal: AbortSignal) {
  const device = change.do === 'create' ? change.value.devices[0]! : change.device;
  const path = `/api/devices/${encodeURIComponent(device)}/schedules`;
  if (change.do === 'create' || change.do === 'edit') {
    const { when, end } = change.value;
    if ('date' in when || !end) throw new Refused(422, false, 'unsupported');
    let revision = change.do === 'edit' ? change.version : '';
    if (!revision) {
      const now = await askNative('switcher', origin, path, signal);
      revision = object(now) ? text(now.revision) : '';
    }
    const body = { revision, start: when.time, end, days: weekdays(when.days) };
    return change.do === 'create'
      ? askNative('switcher', origin, path, signal, 'POST', body)
      : askNative('switcher', origin, `${path}/${change.id}`, signal, 'PUT', body);
  }
  const revision = change.version;
  return change.do === 'delete'
    ? askNative('switcher', origin, `${path}/${change.id}`, signal, 'DELETE', { revision })
    : askNative('switcher', origin, `${path}/${change.id}`, signal, 'PATCH', { revision, enabled: change.enabled });
}

/** Changes one schedule where it is kept. An answer that was lost is told as such, and nothing is sent again. */
export async function changeNative(
  app: ScheduleApp,
  origin: string,
  change: ScheduleChange,
  signal: AbortSignal,
): Promise<ScheduleResult> {
  try {
    if (app === 'dreame') return { result: 'refused', reason: 'unsupported' };
    if (app === 'aircare') await changePurifier(origin, change, signal);
    else if (app === 'switcher') await changeSwitch(origin, change, signal);
    else await changeHousehold(app, origin, change, signal);
    return { result: 'saved' };
  } catch (error) {
    return error instanceof Refused && error.status < 500
      ? { result: 'refused', reason: error.reason.slice(0, 200) }
      : { result: 'unknown' };
  }
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalid = (): never => {
  throw new Error('Invalid schedule change');
};
function scheduleValue(app: ScheduleApp, input: unknown): ScheduleValue {
  if (!object(input) || !object(input.when) || !object(input.set) || !Array.isArray(input.devices)) return invalid();
  const { devices, enabled, end } = input;
  const title = text(input.title).trim();
  const { time, days, date } = input.when;
  const set = settings(app, input.set);
  if (!title || title.length > 80 || typeof enabled !== 'boolean' || !hour(time) || !set) return invalid();
  if (!devices.length || devices.length > (app === 'climate' ? 50 : 1) || !devices.every(id => isDevice(app, id)))
    return invalid();
  if (end !== undefined && (!hour(end) || end === time || date !== undefined)) return invalid();
  const once = date !== undefined;
  if (
    once ? !moment(text(date), hour(time)) : !(Number.isInteger(days) && Number(days) >= 1 && Number(days) <= everyDay)
  )
    return invalid();
  return {
    title,
    devices,
    enabled,
    when: once ? { time: hour(time), date: text(date) } : { time: hour(time), days: Number(days) },
    ...(end !== undefined && { end: hour(end) }),
    set,
  };
}
export function scheduleChange(app: ScheduleApp, input: unknown): ScheduleChange {
  if (!object(input)) return invalid();
  const { id, key, device, version, enabled } = input;
  if (input.do === 'create')
    return typeof key === 'string' && uuid.test(key)
      ? { do: 'create', key, value: scheduleValue(app, input.value) }
      : invalid();
  if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(id) || !isDevice(app, device)) return invalid();
  if (typeof version !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(version)) return invalid();
  const of = { id, device, version };
  if (input.do === 'delete') return { do: 'delete', ...of };
  if (input.do === 'edit') return { do: 'edit', ...of, value: scheduleValue(app, input.value) };
  return input.do === 'enable' && typeof enabled === 'boolean' ? { do: 'enable', ...of, enabled } : invalid();
}

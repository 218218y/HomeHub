import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, previousReceipts, replicaScope, sendEdits, WriteBudget, type Edit } from './settings-replica.mts';

type Api = Pick<
  ControlPlane,
  'origin' | 'home' | 'aircareSchedules' | 'changeAircareSchedule' | 'claimAircareSchedule' | 'finishAircareSchedule'
>;
type Settings = { mode: number; field?: string; value?: number };
type Schedule = {
  device: string;
  model: string;
  name: string;
  minute: number;
  date?: string;
  sensor?: string;
  threshold?: number;
  days: number;
  power: boolean;
  enabled: boolean;
  settings?: Settings;
};
type Row = { value: Schedule | null; revision: number; last: { at: number; outcome: string } | null };
const models = new Set(['zhimi.airp.mb5', 'zhimi.airp.mb5a']);
const number = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

function settings(input: unknown): Settings | undefined {
  if (input === undefined) return undefined;
  const raw = jsonObject(input);
  const { mode, field, value } = raw;
  if (!number(mode, 0, 3) || Object.keys(raw).some(key => !['mode', 'field', 'value'].includes(key)))
    throw new Error('Invalid AirCare mode');
  if (field === undefined && value === undefined) return { mode };
  if (
    typeof field !== 'string' ||
    !(
      (mode === 2 &&
        ((field === 'favoriteLevel' && number(value, 0, 11)) ||
          (field === 'favoriteSpeed' && number(value, 200, 2300)))) ||
      (mode === 3 && ['fanLevel', 'manualLevel'].includes(field) && number(value, 1, 3))
    )
  )
    throw new Error('Invalid AirCare intensity');
  return { mode, field, value: value as number };
}

function schedule(input: unknown): Schedule | null {
  if (input === null) return null;
  const {
    device,
    model,
    name,
    minute,
    days,
    power,
    enabled,
    date,
    sensor,
    threshold,
    settings: configured,
  } = jsonObject(input);
  if (
    typeof device !== 'string' ||
    !/^[a-f0-9]{8}$/.test(device) ||
    typeof model !== 'string' ||
    !models.has(model) ||
    typeof name !== 'string' ||
    !name.trim() ||
    [...name].length > 64 ||
    /[\x00-\x1f\x7f]/u.test(name) ||
    !number(minute, 0, 1439) ||
    !number(days, 1, 127) ||
    ((sensor !== undefined || threshold !== undefined) &&
      (typeof sensor !== 'string' || !/^[a-f0-9]{8}$/.test(sensor) || !number(threshold, 1, 1000))) ||
    (date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) ||
    typeof power !== 'boolean' ||
    typeof enabled !== 'boolean'
  )
    throw new Error('Invalid AirCare schedule');
  const operating = settings(configured);
  if (operating && !power) throw new Error('Invalid AirCare power-off settings');
  return {
    device,
    model,
    name,
    minute,
    days,
    power,
    enabled,
    ...(date && { date }),
    ...(typeof sensor === 'string' && typeof threshold === 'number' && { sensor, threshold }),
    ...(operating && { settings: operating }),
  };
}
function row(input: unknown): Row {
  const entry = jsonObject(input);
  if (!isRevision(entry.revision, 1)) throw new Error('Invalid AirCare schedule revision');
  const last = entry.last == null ? null : jsonObject(entry.last);
  if (
    last &&
    (typeof last.at !== 'number' ||
      !Number.isFinite(last.at) ||
      typeof last.outcome !== 'string' ||
      !['verified', 'rejected', 'unknown', 'partial'].includes(last.outcome))
  )
    throw new Error('Invalid AirCare receipt');
  return { value: schedule(entry.value), revision: entry.revision, last: last as Row['last'] };
}
const israel = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
// A schedule is claimed in the first seconds of its minute. Each computer lets the ones before it try
// first, and the last one still has time to cover for them.
const claimWindow = 12;
const claimStep = 3;
const civil = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
function due(value: Schedule, serverNow: number, rank: number) {
  if (value.date && civil.format(serverNow) !== value.date) return false;
  const time = Object.fromEntries(israel.formatToParts(serverNow).map(part => [part.type, part.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(time.weekday ?? '');
  return (
    value.enabled &&
    day >= 0 &&
    Boolean(value.days & (1 << day)) &&
    value.minute === Number(time.hour) * 60 + Number(time.minute) &&
    Number(time.second) >= claimStep * Math.min(rank, 2) &&
    Number(time.second) < claimWindow
  );
}

type Local = {
  devices(): Promise<unknown>;
  power(device: string, value: boolean, budgetMs: number): Promise<unknown>;
  scheduled?(device: string, settings: Settings, budgetMs: number): Promise<unknown>;
};
export function aircareScheduleEndpoint(port: number): Local {
  const origin = 'http://127.0.0.1:' + port;
  let cookie = '';
  async function request(path: string, body?: unknown) {
    if (!cookie) {
      const bootstrap = await fetch(origin + '/', { redirect: 'error', signal: AbortSignal.timeout(3000) });
      const header = bootstrap.headers.get('set-cookie')?.split(';')[0];
      await bootstrap.body?.cancel();
      if (!bootstrap.ok || !header?.startsWith('homehub_aircare=')) throw new Error('AirCare session unavailable');
      cookie = header;
    }
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: { cookie, origin, 'x-aircare-client': 'web', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(body === undefined ? 3000 : 35000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('AirCare request failed');
    }
    return response.json();
  }
  return {
    devices: () => request('/api/devices'),
    power: (id, value, budgetMs) =>
      request('/api/devices/' + id + '/command', { field: 'power', value, scheduleBudgetMs: budgetMs }),
    scheduled: (id, settings, budgetMs) =>
      request('/api/devices/' + id + '/scheduled-command', { power: true, settings, budgetMs }),
  };
}

const israelMinute = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function minuteMatches(value: Schedule, at: number) {
  if (value.date && civil.format(at) !== value.date) return false;
  const time = Object.fromEntries(israelMinute.formatToParts(at).map(part => [part.type, part.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(time.weekday ?? '');
  return (
    value.enabled &&
    day >= 0 &&
    Boolean(value.days & (1 << day)) &&
    value.minute === Number(time.hour) * 60 + Number(time.minute)
  );
}

// A schedule fires only in the first seconds of its minute, so the replica must read the cloud
// then even if nothing changed. This looks at the last cloud copy on disk, with no request. Three
// seconds on each side absorb a clock that differs a little from the server's.
const clockSlack = 3;
export async function aircareScheduleMinute(directory: string, now = Date.now()) {
  const soon = now + clockSlack * 1000;
  if (Math.floor(soon / 1000) % 60 >= claimWindow + 2 * clockSlack) return false;
  let items: unknown;
  try {
    const cached = await optional(join(directory, 'aircare-schedule-cloud.json'), undefined);
    if (cached === undefined) return false;
    items = jsonObject(cached).items;
  } catch {
    return false;
  }
  if (!items || typeof items !== 'object') return false;
  for (const input of Object.values(items as Record<string, unknown>)) {
    try {
      const value = schedule(jsonObject(input).value);
      if (value && minuteMatches(value, soon)) return true;
    } catch {
      /* an invalid cached row is handled by the next real read */
    }
  }
  return false;
}

export async function syncAircareSchedules(directory: string, api: Api, local: Local, rank = 0) {
  const file = join(directory, 'aircare-schedule-cloud.json');
  const scope = replicaScope(api);
  const datedScope = scope + '|aircare-date-v3';
  const richScope = scope + '|aircare-settings-v2';
  const previous = jsonObject(await optional(file, {}));
  const receivedAt = performance.now();
  const budget = new WriteBudget(6000);
  const snapshot = jsonObject(await api.aircareSchedules());
  if (typeof snapshot.serverNow !== 'number' || !Number.isFinite(snapshot.serverNow))
    throw new Error('AirCare clock unavailable');
  const items: Record<string, Row> = {};
  for (const [id, input] of Object.entries(jsonObject(snapshot.items))) {
    if (!isUuid(id)) throw new Error('Invalid AirCare schedule ID');
    items[id] = row(input);
  }
  const edits = jsonObject(await optional(join(directory, 'aircare-schedule-edits.json'), {}));
  const extended =
    Object.values(items).some(item => item.value?.settings) ||
    Object.values(edits).some(
      input =>
        jsonObject(input).editScope === richScope ||
        (jsonObject(input).value && jsonObject(jsonObject(input).value).settings !== undefined),
    );
  const localView = extended || snapshot.dated === true ? jsonObject(await local.devices()) : undefined;
  const compatible = !extended || localView?.scheduleProtocol === 2;
  const supportsConditions = snapshot.dated === true && localView?.dated === true;
  const changes: [string, Edit][] = [];
  for (const [id, input] of Object.entries(edits)) {
    const edit = jsonObject(input);
    if (!isUuid(id)) throw new Error('Invalid AirCare schedule edit');
    if (
      (!supportsConditions && (edit.editScope === datedScope || items[id]?.value?.sensor || items[id]?.value?.date)) ||
      ((items[id]?.value?.sensor || items[id]?.value?.date) && edit.editScope !== datedScope)
    )
      continue;
    const needsSettings =
      edit.editScope === richScope || items[id]?.value?.settings || (edit.value && jsonObject(edit.value).settings);
    if (compatible || !needsSettings) changes.push([id, edit]);
  }
  const { processed, complete } = await sendEdits(
    {
      name: 'AirCare schedule',
      value: schedule,
      row: (input, id) => ({ ...row(input), last: items[id]?.last ?? null }),
      change: (...change) => api.changeAircareSchedule(...change, snapshot.dated === true),
    },
    changes,
    {
      items,
      receipts: previousReceipts(previous, scope),
      accepts: editScope =>
        editScope === scope || editScope === richScope || (snapshot.dated === true && editScope === datedScope),
      budget,
    },
  );
  const projected = Object.fromEntries(
    Object.entries(items).filter(
      ([, item]) =>
        (compatible || !item.value?.settings) && (supportsConditions || (!item.value?.date && !item.value?.sensor)),
    ),
  );
  await write(file, {
    scope,
    items: projected,
    processed,
    readAt: Date.now(),
    ...(supportsConditions && { dated: true }),
    scheduleProtocol: 2,
  });
  const candidates = Object.entries(projected).filter(
    ([, item]) => item.value && due(item.value, (snapshot.serverNow as number) + performance.now() - receivedAt, rank),
  );
  if (!candidates.length) return complete;
  const localState = localView ?? jsonObject(await local.devices());
  const available = localState.devices;
  if (!Array.isArray(available)) return complete;
  await Promise.allSettled(
    candidates.map(async ([id, item]) => {
      const target = item.value!;
      if (target.settings && (localState.scheduleProtocol !== 2 || !local.scheduled)) return;
      if (
        !available.some(
          device =>
            device?.id === target.device &&
            device.model === target.model &&
            device.availability === 'online' &&
            Array.isArray(device.controls) &&
            device.controls.includes('power') &&
            (!target.settings || device.controls.includes('mode')),
        )
      )
        return;
      let sample: { sensor: string; checkedAt: number; pm25: number } | undefined;
      if (target.sensor) {
        const probe = available.find(d => d?.id === target.sensor && d.availability === 'online');
        const pm25 = probe?.values?.pm25,
          checkedAt = probe?.checkedAt;
        const age = (snapshot.serverNow as number) + performance.now() - receivedAt - checkedAt * 1000;
        if (
          !Number.isSafeInteger(checkedAt) ||
          age < -3000 ||
          age > 45000 ||
          typeof pm25 !== 'number' ||
          !Number.isFinite(pm25) ||
          pm25 > 1000 ||
          pm25 < target.threshold!
        )
          return;
        sample = { sensor: target.sensor, checkedAt, pm25 };
      }
      const started = performance.now();
      const raw = await api.claimAircareSchedule(id, item.revision, target.device, target.model, sample);
      if (raw === null) return;
      const permit = jsonObject(raw);
      if (
        !isUuid(permit.permit) ||
        permit.device !== target.device ||
        permit.power !== target.power ||
        JSON.stringify(settings(permit.settings)) !== JSON.stringify(target.settings) ||
        !number(permit.remainingMs, 1, 12000)
      )
        throw new Error('Invalid AirCare occurrence permit');
      let outcome = 'unknown';
      const remaining = Math.floor(permit.remainingMs - (performance.now() - started));
      if (remaining > 0) {
        try {
          const response = target.settings
            ? await local.scheduled!(target.device, target.settings, remaining)
            : await local.power(target.device, target.power, remaining);
          const result = jsonObject(jsonObject(response).outcome);
          if (result.state === 'verified') outcome = 'verified';
          else if (result.state === 'rejected') outcome = 'rejected';
          else if (result.state === 'partial') outcome = 'partial';
        } catch {
          /* A committed occurrence is never sent twice. */
        }
      }
      await api.finishAircareSchedule(permit.permit, outcome);
    }),
  );
  return complete;
}

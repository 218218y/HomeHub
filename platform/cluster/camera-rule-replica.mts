import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { jsonObject, isUuid, type ControlPlane } from './control-plane.mts';
import { isRevision, previousReceipts, replicaScope, sendEdits } from './settings-replica.mts';

type Api = Pick<
  ControlPlane,
  'origin' | 'home' | 'cameraRules' | 'changeCameraRules' | 'claimCameraRule' | 'finishCameraRule'
>;
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const identity = /^[a-f0-9]{24}$/;
function rules(input: unknown) {
  if (!Array.isArray(input) || input.length > 12) throw Error('Invalid rules');
  return input.map(raw => {
    const { days, time, setting, on } = jsonObject(raw);
    if (
      typeof time !== 'string' ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > 127 ||
      typeof on !== 'boolean' ||
      (setting !== 'humanTracking' && setting !== 'motionTracking')
    )
      throw Error('Invalid rule');
    return { days, time, setting, on };
  });
}
function row(input: unknown) {
  const data = jsonObject(input);
  if (!isRevision(data.revision, 1)) throw Error('Invalid revision');
  return { revision: data.revision, rules: rules(data.rules) };
}
export function dueTracking(input: unknown, now = new Date()) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(p => [p.type, p.value]));
  const weekday = parts.weekday,
    time = parts.hour + ':' + parts.minute;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday ?? '');
  return day < 0 ? undefined : rules(input).find(rule => rule.time === time && rule.days & (1 << day));
}
const projection = (folder: string) => join(folder, 'camera-rules-cloud.json');
export async function cameraRuleMinute(folder: string) {
  const previous = jsonObject(await optional(projection(folder), {}));
  return Object.values(jsonObject(previous.items ?? {})).some(item => dueTracking(row(item).rules));
}

async function local(url: string, body?: object) {
  const result = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    ...(body
      ? {
          method: 'POST',
          headers: { origin: new URL(url).origin, 'x-camera-action': 'settings', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!result.ok) {
    await result.body?.cancel();
    throw Error('Camera unavailable');
  }
  return jsonObject(await result.json());
}
export async function executeTracking(
  api: Api,
  url: string,
  id: string,
  revision: number,
  rule: ReturnType<typeof rules>[number],
) {
  const before = await local(url);
  const expected = jsonObject(before.values)[rule.setting];
  if (
    jsonObject(before.schedule).id !== id ||
    typeof expected !== 'boolean' ||
    !Array.isArray(before.writable) ||
    !before.writable.includes(rule.setting)
  )
    return;
  const start = performance.now(),
    until = Date.now() + 5000;
  const permit = await api.claimCameraRule(id, revision, rule);
  if (!isUuid(permit)) return;
  let outcome = 'unconfirmed';
  try {
    if (performance.now() - start >= 5000 || Date.now() >= until || Date.now() < until - 5000) outcome = 'expired';
    else if (expected === rule.on) outcome = 'unchanged';
    else {
      const after = await local(url, { automatic: id, until, setting: rule.setting, expected, on: rule.on });
      if (jsonObject(after.values)[rule.setting] === rule.on) outcome = 'verified';
    }
  } finally {
    await api.finishCameraRule(permit, outcome);
  }
}
export async function syncCameraRules(folder: string, api: Api, port: number, rank: number) {
  const file = projection(folder),
    scope = replicaScope(api);
  const previous = jsonObject(await optional(file, {}));
  const changes = Object.entries(jsonObject(await optional(join(folder, 'camera-rules.json'), {})));
  let cloud: unknown;
  try {
    cloud = await api.cameraRules();
  } catch (error) {
    if ((error as { status?: number })?.status === 404 && !previous.scope && !changes.length) return true;
    throw error;
  }
  const rows = Object.entries(jsonObject(cloud));
  if ([...rows, ...changes].some(([key]) => !identity.test(key))) throw Error('Invalid camera identity');
  const items = Object.fromEntries(rows.map(([id, input]) => [id, row(input)]));
  const { processed, complete } = await sendEdits(
    { name: 'camera rules', value: rules, row, change: (...args) => api.changeCameraRules(...args) },
    changes.map(([id, input]) => {
      const { rules: value, ...edit } = jsonObject(input);
      return [id, { ...edit, value }];
    }),
    { items, receipts: previousReceipts(previous, scope), accepts: s => s === scope },
  );
  const next = { format: 1, scope, items, processed };
  if (!isDeepStrictEqual(previous, next)) await write(file, next);
  if (!complete || new Date().getSeconds() < Math.min(rank, 5) * 3) return complete;
  const due = Object.entries(items).filter(([, r]) => dueTracking(r.rules));
  if (!due.length) return true;
  const base = 'http://127.0.0.1:' + port;
  const targets = await local(base + '/api/camera-rule-targets');
  async function worker() {
    while (due.length) {
      const [id, r] = due.shift()!;
      const key = targets[id],
        rule = dueTracking(r.rules);
      if (typeof key === 'string' && identity.test(key) && rule)
        await executeTracking(api, base + '/api/devices/' + key + '/settings', id, r.revision, rule).catch(() => {
          failed = true;
        });
    }
  }
  let failed = false;
  await Promise.all([worker(), worker()]);
  return !failed;
}

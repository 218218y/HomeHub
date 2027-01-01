import { commandVerified, nativeApp } from './frontend/native-shortcut-contract.mts';
import type { DreameKind } from './frontend/dreame-shortcut-contract.mts';
import { setTimeout as delay } from 'node:timers/promises';
import {
  askCamera,
  askNative,
  commandRobot,
  object,
  Refused,
  robotSession,
  rows,
  text,
  type Row,
} from './app-requests.mts';
import { cameraPowerPath, decodeCameraPower } from './frontend/camera-shortcut-contract.mts';
import { isDevice, isRuleApp, readable, settable, type RuleApp, type Value } from './home-rules-contract.mts';

// The devices of the home as the rules see them: what each reports, what it can do, and one way to do it. Only fixed
// addresses on this computer are asked, and an application is spoken to exactly as its own page speaks to it.

export type RuleDevice = {
  id: string;
  name: string;
  /** Null when only asking the device itself would tell. */
  online: boolean | null;
  values: Record<string, Value>;
  can: string[];
};
export type Outcome = 'verified' | 'sent' | 'unconfirmed' | 'rejected' | 'unreachable' | 'unsupported';
export type RuleStep = { app: RuleApp; device: string; set: Record<string, Value> };
const known = (app: RuleApp, fields: Iterable<unknown>) =>
  [...fields].filter((field): field is string => typeof field === 'string' && Object.hasOwn(settable[app], field));

function described(app: RuleApp, id: unknown, name: unknown, online: boolean | null, values: Row, can: unknown[]) {
  if (!isDevice(app, id)) return [];
  const told = Object.entries(values).filter(
    ([field, value]) => Object.hasOwn(readable[app], field) && ['boolean', 'number', 'string'].includes(typeof value),
  );
  const device = { id, name: text(name).slice(0, 80) || id, online, can: known(app, can) };
  return [{ ...device, values: online ? (Object.fromEntries(told) as Record<string, Value>) : {} }];
}

async function robots(origin: string, signal: AbortSignal) {
  const session = await robotSession(origin, signal);
  if (!session) return [];
  const { device, connection, phase, battery } = session.snapshot;
  // A robot that is washed or dried by its station is at the station, and one that reports nothing tells nothing.
  const place = phase === 'stationBusy' ? 'docked' : phase === 'unknown' ? undefined : phase;
  const can = ['run', ...(session.childLock === undefined ? [] : ['childLock'])];
  return described('dreame', device.id, device.name, connection === 'online', { phase: place, battery }, can);
}

/** The devices of one application. Nothing here moves or wakes a device. */
export async function ruleDevices(app: RuleApp, origin: string, signal: AbortSignal): Promise<RuleDevice[]> {
  if (app === 'dreame') return robots(origin, signal);
  if (app === 'camera')
    return rows(await askCamera(origin, '/api/cameras/rule-targets', signal)).flatMap(row =>
      described(app, row.key, row.name, null, {}, [
        ...(row.power === true ? ['power'] : []),
        ...(row.settings === true ? Object.keys(settable.camera).filter(field => field !== 'power') : []),
      ]),
    );
  if (app === 'lighting') {
    const view = await askNative(app, origin, '/api/lighting/overview', signal);
    if (!object(view) || !object(view.device) || !object(view.state)) return [];
    const can = Object.keys(view.state);
    const methods = view.device.commands;
    if (view.stepProtocol === 1 && Array.isArray(methods) && methods.includes('get_prop')) {
      for (const channel of ['main', 'ambient'])
        for (const [field, method] of [
          ['brightness', 'set_bright'],
          ['kelvin', 'set_ct_abx'],
        ] as const) {
          const key = channel + '_' + field;
          if (can.includes(key) && methods.includes((channel === 'main' ? '' : 'bg_') + method))
            can.push(key + '_step');
        }
    }
    return described(app, view.device.id, view.name, view.online === true, view.state, can);
  }
  const view = await askNative(app, origin, app === 'climate' ? '/api/overview' : '/api/devices', signal);
  return rows(object(view) && view.devices).flatMap(row => {
    if (app === 'aircare') {
      const values = object(row.values) ? row.values : {};
      const online = row.availability === 'online';
      return described(app, row.id, row.name, online, values, Array.isArray(row.controls) ? row.controls : []);
    }
    if (app === 'switcher') {
      const power = row.state === 'on' ? true : row.state === 'off' ? false : undefined;
      const values = { power, watts: row.watts };
      const switched = row.power === true && row.auth_required !== true;
      const online = row.online === true && row.auth_required !== true;
      return described(app, row.id, row.alias || row.name, online, values, switched ? ['power', 'minutes'] : []);
    }
    const state = object(row.state) ? row.state : {};
    const values = { ...state, power: state.power === undefined ? undefined : state.power === 1 };
    const can = Array.isArray(row.capabilities) ? row.capabilities : [];
    return described(app, row.id, row.name, row.online === true, values, can);
  });
}

/**
 * Asks a camera, and asks again while the camera is busy with somebody else: the application refuses at once instead of
 * letting anybody wait. Only for reading, because what was written may have arrived.
 */
async function askPatiently(origin: string, path: string, signal: AbortSignal): Promise<unknown> {
  for (;;)
    try {
      return await askCamera(origin, path, signal);
    } catch (error) {
      if (!(error instanceof Refused) || error.reason !== 'cameraBusy') throw error;
      await delay(500, undefined, { signal }).catch(() => {
        throw error;
      });
    }
}

async function cameraTarget(origin: string, key: string, signal: AbortSignal) {
  const found = rows(await askCamera(origin, '/api/cameras/rule-targets', signal)).find(row => row.key === key);
  const id = text(found?.id);
  return /^[a-f0-9]{24}$/.test(id)
    ? {
        id,
        power: found?.power === true,
        settings: found?.settings === true,
        detectionBatch: found?.detectionBatch === 1,
      }
    : null;
}
type CameraReport = { values: Row; writable: unknown[]; choices: Map<string, Row[]> };
function cameraAnswer(report: unknown): CameraReport {
  if (!object(report) || !object(report.values) || !Array.isArray(report.writable)) throw new Error('Invalid settings');
  const options = object(report.options) ? Object.entries(report.options) : [];
  return {
    values: report.values,
    writable: report.writable,
    choices: new Map(options.map(([field, list]) => [field, rows(list)])),
  };
}
const cameraReport = async (origin: string, id: string, signal: AbortSignal) =>
  cameraAnswer(await askPatiently(origin, `/api/devices/${id}/settings`, signal));

/** Whether a rule keeps the name of the choice, because every model numbers it in its own way. */
const byName = (field: string) => {
  const kind = settable.camera[field];
  return kind?.kind === 'choice' && kind.values.every(value => typeof value === 'string');
};
/** What this camera lets a rule set, as the camera itself answers now. */
export async function cameraSettings(origin: string, key: string, signal: AbortSignal) {
  const target = await cameraTarget(origin, key, signal);
  if (!target?.settings) return null;
  const { values, writable, choices } = await cameraReport(origin, target.id, signal);
  return known('camera', writable).map(field => {
    const offered = choices.get(field) ?? [];
    if (!byName(field)) return { field, value: values[field], choices: offered.map(({ value }) => value) };
    const now = offered.find(({ value }) => value === values[field])?.label;
    return { field, value: now, choices: offered.map(({ label }) => label) };
  });
}

/** `writing` is called when the camera is about to be told something. Until then nothing has happened to it. */
async function cameraStep(
  origin: string,
  step: RuleStep,
  only: 'check' | 'do',
  signal: AbortSignal,
  writing: () => void,
): Promise<Outcome> {
  const target = await cameraTarget(origin, step.device, signal);
  if (!target) return 'unreachable';
  const { power, ...settings } = step.set;
  const fields = Object.entries(settings);
  if ((power !== undefined && !target.power) || (fields.length && !target.settings)) return 'unsupported';
  const path = cameraPowerPath(target.id);
  if (power !== undefined) {
    const expected = decodeCameraPower(await askPatiently(origin, path, signal)).on;
    if (expected !== power && only === 'do') {
      writing();
      await askCamera(origin, path, signal, 'power', { on: power, expected });
    }
  }
  // A camera that is off now, and that this step turns on, tells its settings only afterwards.
  if (!fields.length || (only === 'check' && power !== undefined)) return 'verified';
  const detection = new Set([
    'surveillance',
    'motionTracking',
    'humanTracking',
    'detectMotion',
    'detectPeople',
    'detectPets',
    'detectSound',
    'detectCrying',
  ]);
  if (target.detectionBatch && fields.every(([key, value]) => detection.has(key) && typeof value === 'boolean')) {
    const payload = { setting: 'ruleDetection', expected: only, value: settings };
    if (only === 'do') writing();
    const response = await askCamera(origin, `/api/devices/${target.id}/settings`, signal, 'settings', payload)
      .then(cameraAnswer)
      .catch((error: unknown) => {
        // Only a confirmed pre-write failure is eligible for the scheduler's retry.
        if (error instanceof Refused && error.reason === 'cameraDetectionNotSent' && power === undefined) return null;
        throw error;
      });
    if (response === null) return 'unreachable';
    if (only === 'check') return fields.every(([key]) => response.writable.includes(key)) ? 'verified' : 'unsupported';
    return fields.every(([key, value]) => response.values[key] === value) ? 'verified' : 'unconfirmed';
  }
  const report = await cameraReport(origin, target.id, signal);
  const wanted = fields.map(([setting, value]) => ({
    setting,
    value: byName(setting) ? report.choices.get(setting)?.find(({ label }) => label === value)?.value : value,
  }));
  if (!wanted.every(({ setting, value }) => value !== undefined && report.writable.includes(setting)))
    return 'unsupported';
  if (only === 'check') return 'verified';
  const { values } = report;
  for (const { setting, value } of wanted) {
    const expected = values[setting];
    if (expected === value) continue;
    const change = { setting, expected, ...(typeof value === 'boolean' ? { on: value } : { value }) };
    const settingsPath = `/api/devices/${target.id}/settings`;
    writing();
    // A write receipt contains only the verified subset. Retain all other preconditions.
    const verified = cameraAnswer(await askCamera(origin, settingsPath, signal, 'settings', change)).values;
    if (verified[setting] !== value) return 'unconfirmed';
    Object.assign(values, verified);
  }
  return 'verified';
}

/** One word for a step that took several requests. */
function together(told: readonly Outcome[]): Outcome {
  const [outcome = 'unconfirmed', ...others] = new Set(told);
  if (!others.length) return outcome;
  return told.includes('rejected') || told.includes('unconfirmed') ? 'unconfirmed' : 'sent';
}

function robotOutcome(receipt: string): Outcome {
  if (receipt === 'verified') return 'verified';
  if (['accepted', 'submitted', 'pending', 'preparing'].includes(receipt)) return 'sent';
  return ['rejected', 'notDispatched', 'runChanged'].includes(receipt) ? 'rejected' : 'unconfirmed';
}
/** The lock says nothing about the cleaning, so each of the two is asked for even if the other was refused. */
async function robotStep(origin: string, { device, set }: RuleStep, signal: AbortSignal): Promise<Outcome> {
  const { childLock, run } = set;
  const told: Outcome[] = [];
  if (childLock !== undefined)
    told.push(robotOutcome(await commandRobot(origin, device, { childLock: childLock === true }, signal)));
  if (run !== undefined)
    told.push(robotOutcome(await commandRobot(origin, device, { kind: run as DreameKind }, signal)));
  return together(told);
}

/** The requests of one step, in the order in which the device needs them. */
function requests({ app, device, set }: RuleStep): { path: string; method: string; body: Row }[] {
  const id = encodeURIComponent(device);
  if (app === 'climate') {
    const wire = Object.entries(set).map(([field, value]) => [
      field,
      typeof value !== 'boolean' ? value : field === 'quiet' && value ? 2 : Number(value),
    ]);
    return [{ path: `/api/devices/${id}/state`, method: 'PATCH', body: Object.fromEntries(wire) }];
  }
  if (app === 'lighting') {
    const relative = Object.keys(set).find(k => k.endsWith('_step'));
    if (relative) {
      const [channel, field] = relative.split('_');
      return [
        { path: `/api/lighting/devices/${id}/step`, method: 'POST', body: { channel, field, delta: set[relative] } },
      ];
    }
  }
  if (app === 'lighting') return [{ path: `/api/lighting/devices/${id}/state`, method: 'PATCH', body: set }];
  if (app === 'switcher') {
    const { power, minutes } = set;
    const body = { on: power, ...(power && minutes !== undefined && { minutes }) };
    return [{ path: `/api/devices/${id}/power`, method: 'POST', body }];
  }
  const order = Object.keys(settable.aircare);
  return Object.entries(set)
    .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
    .map(([field, value]) => ({ path: `/api/devices/${id}/command`, method: 'POST', body: { field, value } }));
}

/** What became of a request, in the words that every application uses. */
function commandOutcome(reply: unknown): Outcome {
  if (commandVerified(reply)) return 'verified';
  const state = object(reply) && object(reply.outcome) ? reply.outcome.state : '';
  return state === 'rejected' ? 'rejected' : state === 'partial' || state === 'uncertain' ? 'unconfirmed' : 'sent';
}

/**
 * Carries out one step, or only finds out whether this computer could. A request whose answer was lost is never sent
 * again: the device may have acted on it.
 */
export async function ruleStep(
  step: RuleStep,
  only: 'check' | 'do',
  origin: string,
  signal: AbortSignal,
): Promise<Outcome> {
  let sending = false;
  try {
    if (step.app === 'camera') return await cameraStep(origin, step, only, signal, () => (sending = true));
    const device = (await ruleDevices(step.app, origin, signal)).find(({ id }) => id === step.device);
    if (!device?.online) return 'unreachable';
    if (!Object.keys(step.set).every(field => device.can.includes(field))) return 'unsupported';
    if (only === 'check') return 'verified';
    sending = true;
    if (!nativeApp(step.app)) return await robotStep(origin, step, signal);
    const told: Outcome[] = [];
    for (const { path, method, body } of requests(step)) {
      const outcome = commandOutcome(await askNative(step.app, origin, path, signal, method, body));
      told.push(outcome);
      // What follows makes no sense for a device that did not take what came first.
      if (outcome === 'rejected') break;
    }
    return together(told);
  } catch (error) {
    if (!sending) return 'unreachable';
    if (!(error instanceof Refused)) return 'unconfirmed';
    if (step.app === 'camera' && ['cameraBusy', 'cameraInUse', 'powerChanged'].includes(error.reason))
      return 'rejected';
    return error.dispatched ? 'unconfirmed' : 'rejected';
  }
}

export function ruleStepInput(value: unknown): { step: RuleStep; only: 'check' | 'do' } {
  if (!object(value) || Object.keys(value).length !== 4 || (value.only !== 'check' && value.only !== 'do'))
    throw new Error('Invalid step');
  const { app, device, set, only } = value;
  if (!isRuleApp(app) || !isDevice(app, device) || !object(set)) throw new Error('Invalid step');
  return { step: { app, device, set: set as Record<string, Value> }, only };
}

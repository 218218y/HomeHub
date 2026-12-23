import { isCursor, label } from './catalog.mts';
import type { Adapter } from './catalog.mts';
import { isUuid, jsonObject } from './control-plane.mts';

type Action = Record<string, boolean | number>;
type Schedule = {
  name: string;
  devices: string[];
  cadence: 'once' | 'weekly' | 'range';
  days: number[];
  time: string | null;
  end: string | null;
  at: string | null;
  action: Action | null;
  profile: string | null;
  enabled: boolean;
  pausedUntil: string | null;
  skipUtc: number | null;
};
export type DefinitionChange = { id: string } & (
  | { kind: 'profile'; value: { name: string; action: Action; icon: string; favorite: boolean } | null }
  | { kind: 'group'; value: { name: string; actions: Record<string, Action> } | null }
  | { kind: 'schedule'; value: Schedule | null }
);
export type DefinitionRecord = DefinitionChange & { revision: number };
export type DefinitionMutation = {
  adapter: Adapter;
  mutationId: string;
  expectedRevision: number;
  changes: DefinitionChange[];
};

const range = (lower: number, upper: number): readonly [number, number] => [lower, upper];
const bit = range(0, 1);
const climateBounds = new Map(
  Object.entries({
    power: bit,
    mode: range(0, 4),
    temperature: range(16, 30),
    fan: range(0, 5),
    vertical: range(0, 11),
    horizontal: range(0, 6),
    turbo: bit,
    quiet: range(0, 2),
    sleep: bit,
    display: bit,
    energy: bit,
    xfan: bit,
    health: bit,
    air: bit,
    clean: bit,
    ifeel: bit,
    lock: bit,
  }),
);
const lightingBounds = new Map(
  Object.entries({
    main_brightness: range(1, 100),
    ambient_brightness: range(1, 100),
    main_kelvin: range(2700, 6500),
    ambient_kelvin: range(2700, 6500),
    ambient_rgb: range(1, 16777215),
    ambient_hue: range(0, 359),
    ambient_saturation: range(0, 100),
    transition_ms: range(0, 10000),
  }),
);
const lightBooleans = new Set(['main_power', 'ambient_power', 'main_night']);

export function definitionAdapter(value: unknown): Adapter {
  if (value === 'climate' || value === 'lighting') return value;
  throw new Error('Invalid definition adapter');
}

export function document(value: unknown, fields: readonly string[]) {
  const doc = jsonObject(value);
  if (Object.keys(doc).length !== fields.length || !fields.every(field => Object.hasOwn(doc, field))) {
    throw new Error('Invalid shared definition fields');
  }
  return doc;
}

function actionFields(adapter: Adapter, input: unknown): Action {
  const action = jsonObject(input);
  const entries = Object.entries(action);
  const bounds = adapter === 'climate' ? climateBounds : lightingBounds;
  if (!entries.length) throw new Error('Missing shared action');
  for (const [key, value] of entries) {
    if (adapter === 'lighting' && lightBooleans.has(key) && typeof value === 'boolean') continue;
    const interval = bounds.get(key);
    if (
      !interval ||
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < interval[0] ||
      value > interval[1] ||
      (key === 'quiet' && value === 1)
    )
      throw new Error('Invalid shared action field');
  }
  if (adapter === 'climate' && action.power === 0 && entries.length !== 1)
    throw new Error('Invalid climate shutdown action');
  if (
    adapter === 'lighting' &&
    (entries.every(([key]) => key === 'transition_ms') ||
      Object.hasOwn(action, 'ambient_hue') !== Object.hasOwn(action, 'ambient_saturation') ||
      ['ambient_kelvin', 'ambient_rgb', 'ambient_hue'].filter(key => Object.hasOwn(action, key)).length > 1 ||
      (action.main_night === true && Object.hasOwn(action, 'main_kelvin')) ||
      entries.some(
        ([key]) =>
          (key !== 'main_power' && key.startsWith('main_') && action.main_power === false) ||
          (key !== 'ambient_power' && key.startsWith('ambient_') && action.ambient_power === false),
      ))
  ) {
    throw new Error('Conflicting lighting action fields');
  }
  return action as Action;
}

const dayValue = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6;
const clock = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const isoPattern =
  /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.\d{1,6})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;

function dateTime(value: unknown, offset: boolean): value is string {
  if (typeof value !== 'string') return false;
  const match = isoPattern.exec(value);
  if (!match?.[1] || match[1].startsWith('0000') || (!offset && match[2])) return false;
  const utc = new Date(`${match[1]}Z`);
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 19) === match[1];
}

function scheduleFields(adapter: Adapter, input: unknown): Schedule {
  const { name, devices, cadence, days, time, end, at, profile, enabled, pausedUntil, skipUtc, action } = document(
    input,
    [
      'name',
      'devices',
      'cadence',
      'days',
      'time',
      'end',
      'at',
      'profile',
      'enabled',
      'pausedUntil',
      'skipUtc',
      'action',
    ],
  );
  if (
    !label(name) ||
    !Array.isArray(devices) ||
    !devices.every(isUuid) ||
    new Set(devices).size !== devices.length ||
    devices.length < 1 ||
    devices.length > (adapter === 'lighting' ? 1 : 200) ||
    !Array.isArray(days) ||
    !days.every(dayValue) ||
    new Set(days).size !== days.length ||
    typeof enabled !== 'boolean' ||
    (pausedUntil !== null && !dateTime(pausedUntil, false)) ||
    (skipUtc !== null && (typeof skipUtc !== 'number' || !Number.isFinite(skipUtc) || Math.abs(skipUtc) > 253402300799))
  ) {
    throw new Error('Invalid shared schedule fields');
  }
  if (profile !== null && (adapter !== 'lighting' || !isUuid(profile) || action !== null))
    throw new Error('Invalid shared schedule profile');
  const settings = profile === null ? actionFields(adapter, action) : null;
  const common = { name, devices, days, profile, enabled, pausedUntil, skipUtc, action: settings };
  if (cadence === 'once' && days.length === 0 && time === null && end === null && dateTime(at, true)) {
    return { ...common, cadence, time, end, at };
  }
  if (days.length && at === null && clock(time)) {
    if (cadence === 'weekly' && end === null) return { ...common, cadence, time, end, at };
    if (cadence === 'range' && clock(end) && time !== end && (adapter !== 'climate' || settings?.power === 1)) {
      return { ...common, cadence, time, end, at };
    }
  }
  throw new Error('Invalid shared schedule cadence');
}

export function definitionChange(adapter: Adapter, input: unknown): DefinitionChange {
  const { id, kind, value } = document(input, ['id', 'kind', 'value']);
  if (
    !isUuid(id) ||
    (kind !== 'profile' && kind !== 'group' && kind !== 'schedule') ||
    (kind === 'group' && adapter !== 'climate') ||
    (kind === 'profile' && adapter !== 'lighting')
  ) {
    throw new Error('Invalid shared definition ID or adapter');
  }
  if (value === null) return { id, kind, value };
  if (kind === 'schedule') return { id, kind, value: scheduleFields(adapter, value) };
  if (kind === 'profile') {
    const { name, action, icon, favorite } = document(value, ['name', 'action', 'icon', 'favorite']);
    if (
      !label(name) ||
      typeof icon !== 'string' ||
      !['sun', 'moon', 'work', 'color'].includes(icon) ||
      typeof favorite !== 'boolean'
    ) {
      throw new Error('Invalid shared profile');
    }
    return { id, kind, value: { name, action: actionFields(adapter, action), icon, favorite } };
  }
  const { name, actions } = document(value, ['name', 'actions']);
  const targets = Object.entries(jsonObject(actions));
  if (!label(name) || targets.length === 0 || targets.length > 200 || targets.some(([target]) => !isUuid(target))) {
    throw new Error('Invalid shared group');
  }
  return {
    id,
    kind,
    value: {
      name,
      actions: Object.fromEntries(targets.map(([target, action]) => [target, actionFields(adapter, action)])),
    },
  };
}

export function definitionMutation(input: unknown): DefinitionMutation {
  const {
    adapter: rawAdapter,
    mutationId,
    expectedRevision,
    changes,
  } = document(input, ['adapter', 'mutationId', 'expectedRevision', 'changes']);
  const adapter = definitionAdapter(rawAdapter);
  if (
    !isUuid(mutationId) ||
    !isCursor(expectedRevision) ||
    !Array.isArray(changes) ||
    changes.length < 1 ||
    changes.length > 64
  ) {
    throw new Error('Invalid shared definition mutation');
  }
  const pending = changes.map(change => definitionChange(adapter, change));
  if (new Set(pending.map(change => change.id)).size !== pending.length)
    throw new Error('Duplicate shared definition ID');
  return { adapter, mutationId, expectedRevision, changes: pending };
}

export function definitionReceipt(input: unknown) {
  const { status, cursor } = document(input, ['status', 'cursor']);
  if ((status !== 'applied' && status !== 'conflict') || !isCursor(cursor))
    throw new Error('Invalid shared definition receipt');
  return { status, cursor };
}

export function definitionRecord(adapter: Adapter, input: unknown): DefinitionRecord {
  const { revision, ...change } = jsonObject(input);
  if (!isCursor(revision) || revision === 0) throw new Error('Invalid shared definition revision');
  return { ...definitionChange(adapter, change), revision };
}

export function definitionPage(value: unknown, expectedAdapter: Adapter, after: number | null) {
  const { adapter, kind, cursor, items } = document(value, ['adapter', 'kind', 'cursor', 'items']);
  if (
    adapter !== expectedAdapter ||
    kind !== (after === null ? 'snapshot' : 'delta') ||
    !isCursor(cursor) ||
    (after !== null && cursor < after) ||
    !Array.isArray(items) ||
    items.length > 1875
  )
    throw new Error('Invalid shared definitions page');
  const records = items.map(item => definitionRecord(expectedAdapter, item));
  if (
    new Set(records.map(record => record.id)).size !== records.length ||
    records.some(
      record => record.revision > cursor || (after === null ? record.value === null : record.revision <= after),
    ) ||
    (after !== null && cursor > after && !records.some(record => record.revision === cursor))
  ) {
    throw new Error('Invalid shared definitions revisions');
  }
  return { adapter: expectedAdapter, kind, cursor, items: records };
}

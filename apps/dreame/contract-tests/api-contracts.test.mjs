import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as d from '../packages/api-contracts/decode.ts';
import { emptySnapshot } from '../packages/api-contracts/index.ts';
import {
  nativeShortcutObservationMatches,
  nativeShortcutReady,
  nativeShortcutStartCommand,
} from '../apps/web/src/nativeShortcutObservation.ts';

import {
  roomDefaults,
  withScheduleRooms,
  moveScheduleRoom,
  validScheduleDraft,
} from '../apps/web/src/scheduleDraft.ts';

test('release versions agree across the web manifest and both dependency locks', () => {
  const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('package.json'));
  const npmLock = JSON.parse(read('../../package-lock.json'));
  const cargoVersion = read('Cargo.toml').match(/^version = "([^"\n]+)"\r?$/m)?.[1];
  const cargoLockVersion = read('Cargo.lock').match(/^name = "dreame-bridge"\r?\nversion = "([^"\n]+)"\r?$/m)?.[1];
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  for (const version of [npmLock.packages['apps/dreame'].version, cargoVersion, cargoLockVersion]) {
    assert.equal(version, manifest.version);
  }
});

const device = { id: 'robot', name: 'Robot', model: 'L20', firmware: '1' };
const map = {
  id: '1',
  name: 'Floor',
  revision: 'rev',
  rotation: 0,
  bounds: [0, 0, 100, 100],
  rooms: [{ id: 1, name: 'Room', center: [20, 20], order: null, type: null, nameIndex: null }],
  shapes: [{ id: 1, d: 'M0 0L20 20Z' }],
  carpet: [],
  noGo: [],
  walls: [],
  dock: null,
  contentBounds: null,
  savedRobot: null,
};
const snapshot = {
  ...emptySnapshot,
  device,
  devices: [device],
  connection: 'online',
  phase: 'docked',
  battery: null,
  charging: null,
  mode: null,
  route: null,
  suction: null,
  water: null,
  activeMap: '1',
  navigationMap: null,
  maps: [{ id: '1', name: 'Floor', revision: 'rev' }],
  freshness: { http: 'online', mqtt: 'offline', progressAt: null },
  live: { id: '1', robot: null, path: '', activeRooms: [], activeZones: [], coverage: { sweep: '', mop: '' } },
  deviceSettings: { childLock: null, volume: 0 },
  consumables: [{ id: 1, name: 'filter', percent: 0, hours: null, canReset: false }],
};
function rejects(parse, values) {
  for (const value of values) assert.throws(() => parse(value), d.InvalidBridgePayload, JSON.stringify(value));
}
test('v1 snapshot normalizes Rust Option nulls, keeps explicit nulls and preserves zero and false', () => {
  const parsed = d.decodeSnapshot(snapshot);
  assert.equal(parsed.battery, undefined);
  assert.equal(parsed.live.robot, undefined);
  assert.equal(parsed.water, null);
  assert.equal(parsed.navigationMap, null);
  assert.equal(parsed.freshness.progressAt, null);
  assert.equal(parsed.deviceSettings.childLock, null);
  assert.equal(parsed.deviceSettings.volume, 0);
  assert.equal(parsed.consumables[0].percent, 0);
  assert.equal(parsed.consumables[0].canReset, false);
  assert.deepEqual(d.decodeSnapshot(emptySnapshot), emptySnapshot);
});
test('vacuum route capability and saved independent routes accept only supported values and stages', () => {
  assert.equal(d.decodeSnapshot(snapshot).vacuumRoutes, undefined);
  assert.deepEqual(d.decodeSnapshot({ ...snapshot, vacuumRoutes: ['standard', 'quick'] }).vacuumRoutes, [
    'standard',
    'quick',
  ]);
  rejects(
    d.decodeSnapshot,
    [['slow'], ['quick', 'quick'], true].map(vacuumRoutes => ({ ...snapshot, vacuumRoutes })),
  );
  const plan = {
    format: 2,
    id: 'p',
    name: 'Plan',
    mode: 'mop',
    sweepPasses: 1,
    strategy: null,
    calibration: { revision: 'r', roomIds: [1], tableExclusion: [0, 0, 100, 100], marginMm: 0, mopPasses: 2 },
    settings: { route: 'slow', sweepRoute: 'quick' },
  };
  assert.deepEqual(d.decodeSavedLivingKitchen([plan]), [plan]);
  const legacy = { ...plan, settings: { route: 'slow' } };
  assert.deepEqual(d.decodeSavedLivingKitchen([legacy]), [legacy]);
  rejects(d.decodeSavedLivingKitchen, [
    [{ ...plan, sweepPasses: undefined }],
    [{ ...plan, settings: { sweepRoute: 'slow' } }],
    [{ ...plan, settings: { sweepRoute: true } }],
  ]);
  assert.equal(
    d.decodeSavedLivingKitchen([{ ...plan, mode: 'sweep', sweepPasses: undefined }])[0].settings.sweepRoute,
    'quick',
  );
});
test('maximum suction is a separate optional fresh observation, not a stored ordinary level', () => {
  assert.equal(d.decodeSnapshot(snapshot).maximumSuctionActive, undefined);
  for (const active of [true, false, null]) {
    const result = d.decodeSnapshot({
      ...snapshot,
      maximumSuctionActive: active,
      maximumSuctionAvailable: active !== null,
    });
    assert.equal(result.maximumSuctionActive, active);
    assert.equal(result.maximumSuctionAvailable, active !== null);
  }
  rejects(d.decodeSnapshot, [
    { ...snapshot, maximumSuctionActive: 1 },
    { ...snapshot, maximumSuctionAvailable: 'true' },
    { ...snapshot, suctionLevels: ['maximum'] },
  ]);
});
test('new auto-switch settings retain false and null and reject invalid types', () => {
  for (const key of [
    'autoDry',
    'mopExtend',
    'sideReach',
    'collisionAvoidance',
    'floorDirection',
    'intensiveCarpet',
    'gapCleaning',
    'mopUnderFurniture',
    'smartDrying',
    'fillLight',
    'petFocusedCleaning',
    'smartMopWashing',
    'silentDrying',
    'cleanCarpetsFirst',
    'sideBrushCarpetRotate',
    'autoMountMop',
    'autoAddDetergent',
    'moppingWithDetergent',
    'hotWashing',
    'stainAvoidance',
    'ultraCleanMode',
  ]) {
    assert.equal(d.decodeSnapshot(snapshot).deviceSettings[key], undefined);
    for (const value of [false, true, null]) {
      const input = { ...snapshot, deviceSettings: { [key]: value } };
      assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
    }
    rejects(
      d.decodeSnapshot,
      [1, 0, 'true', {}].map(value => ({ ...snapshot, deviceSettings: { [key]: value } })),
    );
  }
});
test('station wash selectors accept only semantic levels and preserve absent and null values', () => {
  for (const [key, choices] of [
    ['waterTemperature', ['normal', 'mild', 'warm', 'hot']],
    ['mopWashLevel', ['waterSaving', 'daily', 'deep']],
  ]) {
    assert.equal(d.decodeSnapshot(snapshot).deviceSettings[key], undefined);
    for (const value of [...choices, null]) {
      const input = { ...snapshot, deviceSettings: { [key]: value } };
      assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
    }
    rejects(
      d.decodeSnapshot,
      [0, 1, 4, true, 'max', 'unknown', {}].map(value => ({ ...snapshot, deviceSettings: { [key]: value } })),
    );
  }
});
test('carpet strategy accepts only the three supported semantic values', () => {
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.carpetStrategy, undefined);
  for (const value of ['avoid', 'adaptive', 'removeMop', null]) {
    const input = { ...snapshot, deviceSettings: { carpetStrategy: value } };
    assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
  }
  rejects(
    d.decodeSnapshot,
    [1, 2, 3, true, 'ignore', 'cross', {}].map(value => ({ ...snapshot, deviceSettings: { carpetStrategy: value } })),
  );
});
test('mop extension frequency retains only known semantic values', () => {
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.mopExtendFrequency, undefined);
  for (const value of ['standard', 'intelligent', 'high', null]) {
    const input = { ...snapshot, deviceSettings: { mopExtend: true, mopExtendFrequency: value } };
    assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
  }
  rejects(
    d.decodeSnapshot,
    [0, 1, 7, -1, false, 'other', {}].map(value => ({
      ...snapshot,
      deviceSettings: { mopExtend: true, mopExtendFrequency: value },
    })),
  );
});
test('DND windows explicitly distinguish task-list and legacy firmware', () => {
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.dndSchedule, undefined);
  for (const value of [
    null,
    { source: 'task', enabled: false, start: '22:00', end: '08:00' },
    { source: 'legacy', enabled: true, start: '23:30', end: '06:15' },
  ]) {
    assert.deepEqual(
      d.decodeSnapshot({ ...snapshot, deviceSettings: { dndSchedule: value } }).deviceSettings.dndSchedule,
      value,
    );
  }
  const good = { source: 'task', enabled: true, start: '23:30', end: '06:15' };
  rejects(
    d.decodeSnapshot,
    [
      { ...good, source: 'other' },
      { ...good, enabled: 1 },
      { ...good, start: '24:00' },
      { ...good, end: '8:00' },
      {},
    ].map(value => ({ ...snapshot, deviceSettings: { dndSchedule: value } })),
  );
});
test('existing DND task lists require unique valid task identities and a revision', () => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const task = { id: 2, enabled: false, start: '23:00', end: '07:00', weekdays: 31 };
  const good = { revision, tasks: [task, { ...task, id: 3, weekdays: 127 }] };
  assert.deepEqual(
    d.decodeSnapshot({ ...snapshot, deviceSettings: { dndTaskList: good } }).deviceSettings.dndTaskList,
    good,
  );
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.dndTaskList, undefined);
  assert.equal(
    d.decodeSnapshot({ ...snapshot, deviceSettings: { dndTaskList: null } }).deviceSettings.dndTaskList,
    null,
  );
  rejects(
    d.decodeSnapshot,
    [
      { ...good, revision: 'old' },
      { ...good, tasks: [] },
      { ...good, tasks: [task, task] },
      ...[0, 128, -1, '31'].map(weekdays => ({ revision, tasks: [{ ...task, weekdays }] })),
      { revision, tasks: [{ ...task, id: 0 }] },
      { revision, tasks: [{ ...task, start: '24:00' }] },
    ].map(value => ({ ...snapshot, deviceSettings: { dndTaskList: value } })),
  );
});
test('quiet-window management is capability gated and distinguishes an empty list from missing data', async () => {
  const { observedDndTaskList } = await import('../packages/api-contracts/index.ts');
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const task = { id: 9, enabled: false, start: '23:00', end: '07:00', weekdays: 127 };
  const decode = deviceSettings => d.decodeSnapshot({ ...snapshot, deviceSettings }).deviceSettings;
  assert.equal(observedDndTaskList(decode({})), undefined);
  assert.equal(observedDndTaskList(decode({ dndTaskList: null, dndTaskEmptyRevision: null })), undefined);
  assert.deepEqual(observedDndTaskList(decode({ dndTaskEmptyRevision: revision })), {
    revision,
    tasks: [],
    managementSupported: true,
  });
  const list = { revision, tasks: [task], managementSupported: true };
  assert.deepEqual(observedDndTaskList(decode({ dndTaskList: list })), list);
  assert.equal(
    observedDndTaskList(decode({ dndTaskList: { revision, tasks: [task] } })).managementSupported,
    undefined,
  );
  rejects(
    d.decodeSnapshot,
    [{ dndTaskEmptyRevision: 'old' }, { dndTaskList: { ...list, managementSupported: 'true' } }].map(
      deviceSettings => ({ ...snapshot, deviceSettings }),
    ),
  );
});

test('quiet hour policies are available for valid enabled task lists, not only daily projections', async () => {
  const { dndPolicyAvailable } = await import('../packages/api-contracts/index.ts');
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const task = { id: 1, enabled: true, start: '23:00', end: '07:00', weekdays: 31 };
  const other = { id: 2, enabled: false, start: '14:00', end: '16:00', weekdays: 127 };
  const legacy = { source: 'legacy', enabled: true, start: '22:00', end: '08:00' };
  const available = deviceSettings =>
    dndPolicyAvailable(d.decodeSnapshot({ ...snapshot, deviceSettings }).deviceSettings);
  assert.equal(available({ dndTaskList: { revision, tasks: [task, other] }, dndSchedule: null }), true);
  assert.equal(available({ dndTaskList: { revision, tasks: [task] } }), true);
  assert.equal(available({ dndTaskList: { revision, tasks: [other] }, dndSchedule: legacy }), false);
  assert.equal(
    available({ dndTaskList: { revision, tasks: [task, { ...other, enabled: true, end: other.start }] } }),
    false,
  );
  assert.equal(available({ dndTaskEmptyRevision: revision, dndSchedule: legacy }), false);
  assert.equal(available({ dndSchedule: legacy }), true);
  assert.equal(available({ dndSchedule: { ...legacy, enabled: false } }), false);
  assert.equal(available({ dndSchedule: { ...legacy, end: legacy.start } }), false);
  assert.equal(available({}), false);
});

test('charging windows are typed daily wall-clock values without exposing firmware fields', () => {
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.offPeakCharging, undefined);
  for (const value of [
    null,
    { enabled: false, start: '22:00', end: '08:00' },
    { enabled: true, start: '00:00', end: '23:59' },
  ]) {
    assert.deepEqual(
      d.decodeSnapshot({ ...snapshot, deviceSettings: { offPeakCharging: value } }).deviceSettings.offPeakCharging,
      value,
    );
  }
  const valid = { enabled: true, start: '23:30', end: '06:15' };
  assert.deepEqual(
    d.decodeSnapshot({ ...snapshot, deviceSettings: { offPeakCharging: { ...valid, vendor: 2 } } }).deviceSettings
      .offPeakCharging,
    valid,
  );
  rejects(
    d.decodeSnapshot,
    [
      true,
      {},
      { ...valid, enabled: 1 },
      { ...valid, start: '24:00' },
      { ...valid, end: '08:60' },
      { ...valid, start: '8:00' },
      { enabled: true, start: '22:00' },
    ].map(value => ({ ...snapshot, deviceSettings: { offPeakCharging: value } })),
  );
});
test('legacy mop swing accepts only semantic modes and preserves absent and null values', () => {
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.mopPadSwing, undefined);
  for (const value of ['off', 'auto', 'daily', 'weekly', null]) {
    const input = { ...snapshot, deviceSettings: { mopPadSwing: value } };
    assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
  }
  rejects(
    d.decodeSnapshot,
    [-7, -2, -1, 0, 1, 2, 7, true, 'high', {}].map(value => ({ ...snapshot, deviceSettings: { mopPadSwing: value } })),
  );
});
test('carpet sensitivity exposes only known semantic levels', () => {
  assert.equal(d.decodeSnapshot(snapshot).deviceSettings.carpetSensitivity, undefined);
  for (const value of ['low', 'medium', 'high', null]) {
    const input = { ...snapshot, deviceSettings: { carpetBoost: true, carpetSensitivity: value } };
    assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
  }
  rejects(
    d.decodeSnapshot,
    [0, 1, 2, 3, true, 'unknown', {}].map(value => ({ ...snapshot, deviceSettings: { carpetSensitivity: value } })),
  );
});
test('repeat cleaning modes retain known values and reject raw codes', () => {
  for (const key of ['autoRecleaning', 'autoRewashing']) {
    assert.equal(d.decodeSnapshot(snapshot).deviceSettings[key], undefined);
    for (const value of ['off', 'deepMode', 'allModes', null]) {
      const input = { ...snapshot, deviceSettings: { [key]: value } };
      assert.deepEqual(d.decodeSnapshot(input).deviceSettings, input.deviceSettings);
    }
    rejects(
      d.decodeSnapshot,
      [-2, -1, 0, 1, 2, true, 'unknown', {}].map(value => ({ ...snapshot, deviceSettings: { [key]: value } })),
    );
  }
});
test('snapshot exposes the transaction lock without conflating it with robot motion', () => {
  assert.equal(d.decodeSnapshot({ ...snapshot, phase: 'idle', exclusionBusy: true }).exclusionBusy, true);
  assert.equal(d.decodeSnapshot({ ...snapshot, phase: 'idle', exclusionBusy: false }).exclusionBusy, false);
  assert.equal(d.decodeSnapshot(snapshot).exclusionBusy, undefined);
  rejects(d.decodeSnapshot, [{ ...snapshot, exclusionBusy: 'false' }]);
});
test('snapshot rejects malformed nested state and unknown capability enums before UI publication', () => {
  rejects(d.decodeSnapshot, [
    null,
    [],
    { ...snapshot, connection: 'other' },
    { ...snapshot, battery: '80' },
    { ...snapshot, modes: ['invalid'] },
    { ...snapshot, station: [null] },
    { ...snapshot, device: { id: 'a' } },
    { ...snapshot, devices: [device, device] },
    { ...snapshot, live: { ...snapshot.live, activeZones: [[0, 0, 0, 4]] } },
    { ...snapshot, live: { ...snapshot.live, robot: { x: 1, y: 2, angle: '0' } } },
    { ...snapshot, consumables: [{ id: 1, name: 'filter', canReset: 'false' }] },
    { ...snapshot, freshness: { http: 'online' } },
  ]);
});
test('bootstrap validates protocol version, csrf and all devices', () => {
  const value = { csrf: 'token', devices: [device], snapshot, apiVersion: 1, engineVersion: 'test' };
  assert.equal(d.decodeBootstrap(value).snapshot.device.id, device.id);
  rejects(d.decodeBootstrap, [
    { ...value, apiVersion: 2 },
    { ...value, csrf: '' },
    { ...value, devices: [null] },
  ]);
  assert.equal(d.decodeBootstrap({ ...value, apiVersion: undefined }).apiVersion, undefined);
});
test('the home default robot is one robot or none, with whether this computer lost a race for it', () => {
  const value = { csrf: 'token', devices: [device], snapshot, apiVersion: 1, deviceRouting: true };
  assert.equal(d.decodeBootstrap(value).defaultDevice, undefined);
  assert.deepEqual(d.decodeBootstrap({ ...value, defaultDevice: { id: device.id, conflict: false } }).defaultDevice, {
    id: device.id,
    conflict: false,
  });
  assert.deepEqual(d.decodeDefaultDevice({ id: null, conflict: true }), { id: null, conflict: true });
  rejects(d.decodeDefaultDevice, [
    null,
    {},
    { id: '', conflict: false },
    { id: device.id },
    { id: null, conflict: 'false' },
    { conflict: false },
  ]);
  rejects(d.decodeBootstrap, [{ ...value, defaultDevice: { id: 7, conflict: false } }]);
});
test('map geometry validates finite ordered bounds, room identities and all nested coordinates', () => {
  const parsed = d.decodeMap(map);
  assert.equal(parsed.dock, undefined);
  assert.equal(parsed.rooms[0].order, undefined);
  assert.deepEqual(parsed.bounds, map.bounds);
  rejects(d.decodeMap, [
    { ...map, bounds: [1, 2] },
    { ...map, bounds: [10, 10, 0, 20] },
    { ...map, bounds: [0, 0, Infinity, 5] },
    { ...map, rooms: [map.rooms[0], map.rooms[0]] },
    { ...map, rooms: [{ ...map.rooms[0], center: ['1', 2] }] },
    { ...map, walls: [[0, 0, 1]] },
    { ...map, shapes: [{ id: 1, d: {} }] },
    { ...map, dock: { x: 0, y: 0 } },
  ]);
  assert.deepEqual(d.decodeMap({ ...map, walls: [[3, 4, 0, 0]] }).walls, [[3, 4, 0, 0]]);
});
test('live map responses require a device and revision while historical geometry keeps its own contract', () => {
  const live = { ...map, deviceId: device.id };
  assert.equal(d.decodeLiveMap(live).deviceId, device.id);
  rejects(d.decodeLiveMap, [map, { ...live, deviceId: '' }, { ...live, revision: undefined }]);
  assert.equal(d.decodeHistoryMap({ map, path: '' }).map.id, map.id);
});
test('optional map layers carry their own revision and reject malformed coordinates', () => {
  const overlays = {
    overlayRevision: 'draw-v2',
    carpetEllipses: [[-100, 200, 1200, 900]],
    thresholds: [[1, 2, 3, 4]],
    impassableThresholds: [[5, 6, 7, 8]],
    furnitureItems: [{ kind: 1, center: [12, 15], width: 2000, height: 1000, angle: 270 }],
    ramps: [{ bounds: [1, 2, 4, 5], angle: 90 }],
  };
  const result = d.decodeMap({ ...map, ...overlays });
  for (const key of Object.keys(overlays)) assert.deepEqual(result[key], overlays[key]);
  rejects(d.decodeMap, [
    {
      ...map,
      furnitureItems: [{ kind: 6, center: [12, 15], width: 0, height: 1000, angle: 90 }],
    },
    { ...map, ramps: [{ bounds: [4, 2, 1, 5], angle: 90 }] },
    { ...map, thresholds: [[0, 0, Infinity, 1]] },
    { ...map, carpetEllipses: [[1, 2, 0, 900]] },
  ]);
});
test('lifetime totals distinguish an unreported counter from zero', () => {
  assert.deepEqual(d.decodeCleaningTotals({ jobs: 0, area: null, minutes: 25 }), { jobs: 0, minutes: 25 });
  rejects(d.decodeCleaningTotals, [{ minutes: -1 }, { jobs: 0x100000000 }, { area: 1.5 }]);
});
test('history accepts an absent map but rejects a corrupt historical geometry or timestamp', () => {
  assert.equal(d.decodeHistoryMap(null), null);
  assert.equal(d.decodeHistoryMap({ map, path: '' }).map.id, '1');
  assert.equal(
    d.decodeHistory([{ id: 'x', started: null, minutes: 0, area: 0, outcome: 'complete' }])[0].started,
    undefined,
  );
  rejects(d.decodeHistoryMap, [{ map: { ...map, rooms: null }, path: '' }]);
  rejects(d.decodeHistory, [[{ id: 'x', started: '2024', outcome: 'complete' }]]);
});
test('schedule and profile decoders reject malformed arrays and nonnumeric settings', () => {
  const schedule = { id: 2, time: '08:00', days: Array(7).fill(true), weekly: true, enabled: false, rooms: null };
  assert.deepEqual(d.decodeSchedules({ supported: true, items: [schedule] }).items, [schedule]);
  assert.equal(
    d.decodeSchedules({ supported: true, items: [{ ...schedule, timingEditable: false }] }).items[0].timingEditable,
    false,
  );
  assert.equal(
    d.decodeSchedules({ supported: true, items: [{ ...schedule, timingEditable: true }] }).items[0].timingEditable,
    true,
  );
  rejects(d.decodeSchedules, [{ supported: true, items: [{ ...schedule, timingEditable: 1 }] }]);
  rejects(d.decodeSchedules, [
    { supported: true, items: [{ ...schedule, days: [true] }] },
    { supported: 'true', items: [] },
  ]);
  const profile = { roomId: 1, suction: 0, water: 18, passes: 1, route: null, routes: [] };
  assert.equal(d.decodeProfiles({ profiles: [profile] }).profiles[0].route, undefined);
  rejects(d.decodeProfiles, [{ profiles: [{ ...profile, passes: 0 }] }, { profiles: [{ ...profile, water: '18' }] }]);
});
test('view preferences match bridge bounds and reject corrupt conflict data', () => {
  const view = { zoom: 1, offset: [-2, 2], rotation: 270, changedAt: 1 };
  assert.deepEqual(d.decodeView(view), view);
  assert.equal(d.decodeOptionalView(null), null);
  rejects(d.decodeView, [
    { ...view, zoom: '1' },
    { ...view, rotation: 45 },
    { ...view, offset: [0, 3] },
    { ...view, changedAt: -1 },
  ]);
});
test('room shortcuts reject duplicates, unknown rooms shape and invalid signatures', () => {
  const shortcut = { id: 'shortcut', name: 'Room', revision: 'r', rooms: [1, 2], passes: 0, signature: null };
  assert.deepEqual(d.decodeShortcuts([shortcut]), [shortcut]);
  rejects(d.decodeShortcuts, [
    [shortcut, shortcut],
    [{ ...shortcut, rooms: [1, 1] }],
    [{ ...shortcut, signature: 'broken' }],
    [{ ...shortcut, passes: 4 }],
  ]);
});
test('drive and receipt decoders distinguish acknowledgement from invalid or uncertain state', () => {
  assert.deepEqual(d.decodeDriveStop({ state: 'uncertain' }), { state: 'uncertain' });
  assert.equal(d.decodeDriveHold({ accepted: false }).accepted, false);
  assert.equal(d.decodeReceiptRecord({ id: 'cmd', status: 'pending', reviewed: false }).reviewed, false);
  rejects(d.decodeDriveLease, [{ lease: '' }, { lease: 7 }]);
  rejects(d.decodeDriveHold, [{ accepted: 'true' }]);
  rejects(d.decodeDriveStatus, [{ available: true, stopUncertain: 'false' }, { available: true }]);
  rejects(d.decodeDriveStop, [{ state: 'recovered' }]);
  rejects(d.decodeDriveRecovery, [{ state: 'stopAcknowledged' }]);
  rejects(d.decodeReceipt, [
    { id: 'cmd', status: 'pending' },
    { id: 'cmd', status: 'unexpected' },
  ]);
  rejects(d.decodeReceiptRecord, [{ id: 'cmd', status: 'verified', reviewed: 'false' }]);
});
test('read-only diagnostics validate nested probe and photo data without exposing unknown fields', () => {
  const probe = {
    model: 'L20',
    firmware: '1',
    engineVersion: '1',
    phase: 'docked',
    observedAt: 1,
    readMillis: 0,
    routeProbe: {
      cleanRoute: null,
      wetness: 0,
      suctionMax: 0,
      backWashType: 2,
      washInterval: 15,
      aiObstacleMask: 2056,
      mopPressureRaw: 0,
      mopTemperatureRaw: 1,
      batteryChargeLimitRaw: 80,
    },
    secret: 'not a contract field',
  };
  assert.deepEqual(d.decodeProbe(probe).routeProbe, probe.routeProbe);
  assert.equal(Object.hasOwn(d.decodeProbe(probe), 'secret'), false);
  rejects(d.decodeProbe, [
    { ...probe, routeProbe: null },
    { ...probe, routeProbe: { wetness: '20' } },
    { ...probe, routeProbe: { suctionMax: true } },
    { ...probe, routeProbe: { backWashType: '2' } },
    { ...probe, routeProbe: { washInterval: '15' } },
    ...[-1, 4294967296, 1.5, '2056', true].map(aiObstacleMask => ({ ...probe, routeProbe: { aiObstacleMask } })),
  ]);
  assert.deepEqual(d.decodeProbe({ ...probe, routeProbe: { cleanRoute: null } }).routeProbe, { cleanRoute: null });
  rejects(d.decodePhotos, [[{ id: 'photo', pet: 'false' }]]);
  rejects(d.decodeCameraAccess, [
    { state: 'open' },
    { state: 'codeNeeded', session: 'opened' },
    { state: 'somethingNew' },
    { state: 'codeRefused', triesLeft: -1 },
  ]);
  assert.equal(d.decodeCameraAccess({ state: 'codeRefused', triesLeft: null }).triesLeft, undefined);
  rejects(d.decodeCameraPhoto, [{ id: '', takenAt: 1 }, { id: 'photo' }, { id: 'photo', takenAt: '1' }]);
  const shot = { id: 'photo', takenAt: 1 };
  rejects(d.decodeCameraAlbum, [{ photos: [shot, shot], storage: null }, { photos: [shot] }]);
});

test('real browser API boundary rejects malformed successful JSON and never repeats a write', async t => {
  const previous = globalThis.location;
  globalThis.location = { pathname: '/apps/dreame/' };
  t.after(() => {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  });
  const api = await import('../apps/web/src/api.ts');
  const calls = [];
  const responses = [
    new Response(JSON.stringify({ accepted: 'true' })),
    new Response(JSON.stringify({ accepted: true })),
    new Response('', { status: 429 }),
    new Response(JSON.stringify({ id: 'other', status: 'verified' })),
    new Response(JSON.stringify({ zoom: 900, rotation: 0, offset: [0, 0] }), { status: 409 }),
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return responses.shift();
  });
  await assert.rejects(
    api.read('/drive', d.decodeDriveHold, 'POST', { action: 'hold' }, 'csrf'),
    d.InvalidBridgePayload,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/apps/dreame/api/v1/drive');
  assert.equal(calls[0].options.headers['X-Dreame-CSRF'], 'csrf');
  assert.deepEqual(await api.read('/drive', d.decodeDriveHold, 'POST', { action: 'hold' }, 'csrf'), { accepted: true });
  await assert.rejects(
    api.read('/drive', d.decodeDriveStatus),
    error => error instanceof api.ApiError && error.status === 429,
  );
  await assert.rejects(api.readReceipt('expected'), /invalid command receipt/);
  await assert.rejects(
    api.saveMapPreference('/view', { zoom: 1, rotation: 0, offset: [0, 0] }, 'csrf'),
    d.InvalidBridgePayload,
  );
  assert.equal(calls.length, 5);
});

test('logout and map preference success require a confirmed result rather than a status code alone', async t => {
  rejects(d.decodeLogout, [{ disconnected: false }, { disconnected: 'true' }, {}]);
  assert.equal(d.decodeLogout({ disconnected: true }).disconnected, true);
  const api = await import('../apps/web/src/api.ts');
  const view = { zoom: 1, rotation: 90, offset: [0, 0], changedAt: 20 };
  const responses = [
    new Response(JSON.stringify({ ...view, changedAt: 10 })),
    new Response('{}'),
    new Response(JSON.stringify(view)),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(api.saveMapPreference('/view', view, 'csrf'), /not confirmed/);
  await assert.rejects(api.saveMapPreference('/view', view, 'csrf'), d.InvalidBridgePayload);
  assert.equal(await api.saveMapPreference('/view', view, 'csrf'), undefined);
  assert.equal(fetch.mock.callCount(), 3);
});

test('map preference reports a rejected save without repeating it and keeps exact fractional confirmation', async t => {
  const api = await import('../apps/web/src/api.ts');
  const view = {
    zoom: 1.1051709180756477,
    rotation: 90,
    offset: [0.9215686321258545, -0.12345678901234566],
    changedAt: 1797330000123456,
  };
  const responses = [
    new Response('', { status: 500 }),
    new Response(JSON.stringify(view)),
    new Response(JSON.stringify({ ...view, offset: [0.9215686321258544, view.offset[1]] })),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(
    api.saveMapPreference('/view', view, 'csrf'),
    error => error instanceof api.ApiError && error.status === 500 && error.message === 'mapPreferenceRejected',
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await api.saveMapPreference('/view', view, 'csrf'), undefined);
  await assert.rejects(api.saveMapPreference('/view', view, 'csrf'), /not confirmed/);
  assert.equal(fetch.mock.callCount(), 3);
});

test('the reason for missing quiet hours is one of the known ones', () => {
  const decode = deviceSettings => d.decodeSnapshot({ ...snapshot, deviceSettings }).deviceSettings;
  assert.equal(decode({}).dndUnavailable, undefined);
  for (const reason of ['notReported', 'stale', 'unreadable', null])
    assert.equal(decode({ dndUnavailable: reason }).dndUnavailable, reason);
  rejects(d.decodeSnapshot, [{ ...snapshot, deviceSettings: { dndUnavailable: 'other' } }]);
});

test('independent native mode guard must be explicitly advertised by the bridge', () => {
  assert.equal(d.decodeSnapshot(snapshot).independentNativePassGuard, undefined);
  assert.equal(d.decodeSnapshot({ ...snapshot, independentNativePassGuard: true }).independentNativePassGuard, true);
  assert.equal(d.decodeSnapshot({ ...snapshot, independentNativePassGuard: false }).independentNativePassGuard, false);
  rejects(d.decodeSnapshot, [{ ...snapshot, independentNativePassGuard: 'true' }]);
});

test('demo vacuum mode exposes two routes without changing suction or water', async () => {
  const { demoSnapshot, runDemo } = await import('../apps/web/src/demo.ts');
  const sweep = runDemo(demoSnapshot, { kind: 'mode', value: 'sweep' });
  assert.deepEqual(sweep.routes, ['standard', 'quick']);
  const quick = runDemo(sweep, { kind: 'route', value: 'quick' });
  assert.equal(quick.route, 'quick');
  assert.equal(quick.suction, sweep.suction);
  assert.equal(quick.water, sweep.water);
  assert.deepEqual(runDemo(quick, { kind: 'mode', value: 'mop' }).routes, ['standard', 'intensive', 'slow', 'quick']);
});

test('a mode that mops starts with the thorough route, which can then be changed', async () => {
  const { demoSnapshot, runDemo } = await import('../apps/web/src/demo.ts');
  const choose = value => runDemo({ ...demoSnapshot, route: 'quick' }, { kind: 'mode', value, thoroughRoute: true });
  assert.deepEqual(
    ['mop', 'sweepThenMop', 'both', 'sweep'].map(value => choose(value).route),
    ['intensive', 'intensive', 'standard', 'quick'],
  );
  assert.equal(runDemo(choose('mop'), { kind: 'route', value: 'standard' }).route, 'standard');
});

test('demo quiet-window add and delete preserve the other entries and reject stale revisions', async () => {
  const { demoSnapshot, runDemo } = await import('../apps/web/src/demo.ts');
  const { observedDndTaskList } = await import('../packages/api-contracts/index.ts');
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const original = { id: 9, enabled: false, start: '23:00', end: '07:00', weekdays: 31 };
  const state = {
    ...demoSnapshot,
    deviceSettings: {
      ...demoSnapshot.deviceSettings,
      dndTaskList: { revision, tasks: [original], managementSupported: true },
    },
  };
  const add = {
    kind: 'setting',
    setting: { kind: 'dndTaskAdd', value: { revision, window: { enabled: true, start: '14:00', end: '16:00' } } },
  };
  const added = runDemo(state, add);
  const list = observedDndTaskList(added.deviceSettings);
  assert.deepEqual(list.tasks, [original, { id: 10, weekdays: 127, ...add.setting.value.window }]);
  assert.notEqual(list.revision, revision);
  assert.deepEqual(runDemo(added, add).deviceSettings, added.deviceSettings);
  const remove = (id, revision) => ({ kind: 'setting', setting: { kind: 'dndTaskDelete', value: { id, revision } } });
  assert.deepEqual(runDemo(added, remove(9, revision)).deviceSettings, added.deviceSettings);
  const removed = runDemo(added, remove(10, list.revision));
  assert.deepEqual(observedDndTaskList(removed.deviceSettings).tasks, [original]);
  const empty = runDemo(removed, remove(9, observedDndTaskList(removed.deviceSettings).revision));
  assert.equal(empty.deviceSettings.dndTaskList, null);
  assert.deepEqual(observedDndTaskList(empty.deviceSettings).tasks, []);
  const recreated = runDemo(empty, {
    ...add,
    setting: { ...add.setting, value: { ...add.setting.value, revision: empty.deviceSettings.dndTaskEmptyRevision } },
  });
  assert.equal(observedDndTaskList(recreated.deviceSettings).tasks[0].id, 1);
});

test('locating a demo robot never changes its cleaning or device settings', async () => {
  const { demoSnapshot, runDemo } = await import('../apps/web/src/demo.ts');
  const next = runDemo(demoSnapshot, { kind: 'locate' });
  assert.deepEqual({ ...next, updatedAt: demoSnapshot.updatedAt }, demoSnapshot);
});

test('advanced mop and battery levels preserve optional/null observations and reject unknown values', () => {
  for (const [mopPressure, mopTemperature, batteryChargeLimit] of [
    ['light', 'warm', 80],
    ['normal', 'normal', 90],
    ['normal', 'warm', 100],
    [null, null, null],
  ]) {
    const deviceSettings = { mopPressure, mopTemperature, batteryChargeLimit };
    assert.deepEqual(d.decodeSnapshot({ ...snapshot, deviceSettings }).deviceSettings, deviceSettings);
  }
  assert.deepEqual(d.decodeSnapshot({ ...snapshot, deviceSettings: {} }).deviceSettings, {});
  for (const [key, invalidValues] of [
    ['mopPressure', [1, 'strong', true]],
    ['mopTemperature', [0, 'hot', false]],
    ['batteryChargeLimit', [0, 85, 101, '80', true]],
  ]) {
    rejects(
      d.decodeSnapshot,
      invalidValues.map(value => ({ ...snapshot, deviceSettings: { [key]: value } })),
    );
  }
});

test('native station maintenance is an optional, strictly decoded capability and readiness contract', () => {
  const snapshot = { ...emptySnapshot, connection: 'online', phase: 'docked' };
  assert.equal(d.decodeSnapshot(snapshot).stationMaintenance, undefined);
  for (const kind of ['drainRobotWater', 'cleanStation']) {
    for (const available of [true, false]) {
      const actions = [{ kind, available }];
      assert.deepEqual(d.decodeSnapshot({ ...snapshot, stationMaintenance: actions }).stationMaintenance, actions);
    }
  }
  for (const stationMaintenance of [
    [{ kind: 'drain', available: true }],
    [{ kind: 'cleanStation', available: 'true' }],
    [{ kind: 'cleanStation' }],
    [
      { kind: 'cleanStation', available: true },
      { kind: 'cleanStation', available: false },
    ],
    { kind: 'cleanStation', available: true },
  ]) {
    assert.throws(() => d.decodeSnapshot({ ...snapshot, stationMaintenance }), d.InvalidBridgePayload);
  }
});

test('station duration, wash method and reported drying progress are strictly decoded', () => {
  for (const dryingTime of [2, 3, 4, null]) {
    const deviceSettings = { dryingTime };
    assert.deepEqual(d.decodeSnapshot({ ...snapshot, deviceSettings }).deviceSettings, deviceSettings);
  }
  rejects(
    d.decodeSnapshot,
    [1, 5, 2.5, '3', true].map(dryingTime => ({ ...snapshot, deviceSettings: { dryingTime } })),
  );
  for (const washFrequency of [
    { method: 'area', interval: 15 },
    { method: 'time', interval: 10 },
    { method: 'room', interval: null },
    { method: 'smart', interval: null },
    null,
  ]) {
    assert.deepEqual(
      d.decodeSnapshot({ ...snapshot, deviceSettings: { washFrequency } }).deviceSettings.washFrequency,
      washFrequency,
    );
  }
  rejects(
    d.decodeSnapshot,
    [
      { method: 'area', interval: 0 },
      { method: 'time', interval: 256 },
      { method: 'room', interval: 10 },
      { method: 'smart' },
      { method: 'other', interval: null },
    ].map(washFrequency => ({ ...snapshot, deviceSettings: { washFrequency } })),
  );
  for (const dryingEstimate of [{ percent: 40, minutesLeft: 108 }, { percent: 99, minutesLeft: 0 }, null])
    assert.deepEqual(d.decodeSnapshot({ ...snapshot, dryingEstimate }).dryingEstimate, dryingEstimate);
  for (const dryingEstimate of [{ percent: 40 }, { percent: 101, minutesLeft: 0 }, { percent: 1, minutesLeft: -1 }])
    assert.throws(() => d.decodeSnapshot({ ...snapshot, dryingEstimate }));
  for (const dryingProgress of [0, 50, 100, null])
    assert.equal(d.decodeSnapshot({ ...snapshot, dryingProgress }).dryingProgress, dryingProgress);
  rejects(
    d.decodeSnapshot,
    [-1, 101, 1.5, '50'].map(dryingProgress => ({ ...snapshot, dryingProgress })),
  );
});

test('native shortcut admission requires matching fresh catalogue and detail observations', () => {
  const shortcut = { id: 32, name: 'Kitchen', activity: 'idle' };
  const catalogue = { status: 'online', shortcuts: [shortcut, { id: 33, name: 'Other', activity: 'idle' }] };
  const detail = {
    shortcut: { ...shortcut },
    mapId: '1',
    revision: 'a'.repeat(64),
    trialStart: true,
    tasks: [[{ roomId: 1, mode: 'sweep', passes: 1, suction: 'standard', wetness: null, route: null }]],
  };
  assert.equal(nativeShortcutObservationMatches(catalogue, detail, 32), true);
  assert.equal(nativeShortcutReady(catalogue, detail, 32), true);
  assert.deepEqual(nativeShortcutStartCommand(catalogue, detail, 32, map), {
    kind: 'startNativeShortcut',
    shortcutId: 32,
    revision: detail.revision,
    mapId: '1',
    mapRevision: map.revision,
  });
  for (const [list, value, id] of [
    [undefined, detail, 32],
    [catalogue, undefined, 32],
    [catalogue, detail, undefined],
    [catalogue, detail, 33],
    [{ status: 'unsupported', shortcuts: [] }, detail, 32],
    [{ ...catalogue, shortcuts: [] }, detail, 32],
    [catalogue, { ...detail, shortcut: { ...shortcut, name: 'Renamed' } }, 32],
    [catalogue, { ...detail, shortcut: { ...shortcut, activity: 'running' } }, 32],
  ]) {
    assert.equal(nativeShortcutObservationMatches(list, value, id), false);
    assert.equal(nativeShortcutReady(list, value, id), false);
    assert.equal(nativeShortcutStartCommand(list, value, id, map), undefined);
  }
  for (const value of [
    { ...detail, trialStart: false },
    { ...detail, tasks: null },
    { ...detail, tasks: [] },
  ]) {
    assert.equal(nativeShortcutReady(catalogue, value, 32), false);
  }
  for (const activity of ['running', 'unknown']) {
    const list = { ...catalogue, shortcuts: [shortcut, { ...catalogue.shortcuts[1], activity }] };
    assert.equal(nativeShortcutObservationMatches(list, detail, 32), true);
    assert.equal(nativeShortcutReady(list, detail, 32), false);
    assert.equal(nativeShortcutStartCommand(list, detail, 32, map), undefined);
  }
  for (const floor of [undefined, { ...map, id: '2' }, { ...map, revision: undefined }]) {
    assert.equal(nativeShortcutStartCommand(catalogue, detail, 32, floor), undefined);
  }
});

test('native shortcut detail preserves the two combined room modes and their settings', () => {
  const tasks = [
    [{ roomId: 6, mode: 'both', passes: 2, suction: 'turbo', wetness: 22, route: 'standard' }],
    [{ roomId: 1, mode: 'sweepThenMop', passes: 1, suction: 'standard', wetness: 16, route: 'standard' }],
  ];
  const detail = {
    shortcut: { id: 34, name: 'Rooms', activity: 'idle' },
    mapId: '5',
    revision: 'a'.repeat(64),
    trialStart: false,
    tasks,
  };
  assert.deepEqual(d.decodeNativeShortcut(detail), detail);
  assert.throws(() => d.decodeNativeShortcut({ ...detail, tasks: [[{ ...tasks[0][0], wetness: 33 }]] }));
});

test('schedule room settings are optional and must match the room IDs in order', () => {
  const first = { room: 2, passes: 1, suction: 1, mode: 2, wetness: 16 };
  const second = { room: 4, passes: 3, suction: 3, mode: 0, wetness: 32 };
  const item = { id: 1, time: '22:00', days: Array(7).fill(true), weekly: true, enabled: true, rooms: [2, 4] };
  const response = roomTasks => ({ supported: true, revision: 'revision', items: [{ ...item, roomTasks }] });
  assert.deepEqual(d.decodeSchedules(response([first, second])).items[0].roomTasks, [first, second]);
  assert.equal(d.decodeSchedules(response(null)).items[0].roomTasks, undefined);
  rejects(d.decodeSchedules, [
    response([]),
    response([second, first]),
    response([first, first]),
    response([first]),
    response([first, { ...second, wetness: 0 }]),
    response([first, { ...second, mode: 3 }]),
    response([first, { ...second, suction: 4 }]),
    response([first, { ...second, passes: 4 }]),
  ]);
});

test('individual schedule creation preserves task settings by room and validates exact order', () => {
  const initial = {
    floor: '7',
    mapRevision: 'rev',
    rooms: [2, 4],
    time: '09:00',
    days: Array(7).fill(true),
    weekly: true,
    passes: 1,
    suction: 1,
    mode: 2,
    wetness: 16,
  };
  const allowed = new Set([2, 4, 5, 64]);
  const draft = {
    ...initial,
    roomTasks: [roomDefaults(initial, 2), { ...roomDefaults(initial, 4), wetness: 24, passes: 3 }],
  };
  assert.equal(validScheduleDraft(initial, allowed, false), true);
  assert.equal(validScheduleDraft(draft, allowed, false), false);
  assert.equal(validScheduleDraft(draft, allowed, true), true);
  const moved = moveScheduleRoom(draft, 1, -1);
  assert.deepEqual(moved.rooms, [4, 2]);
  assert.deepEqual(moved.roomTasks, [draft.roomTasks[1], draft.roomTasks[0]]);
  assert.deepEqual(moveScheduleRoom(draft, 0, -1), draft);
  assert.deepEqual(draft.rooms, [2, 4]);
  const edited = withScheduleRooms(moved, [4, 5]);
  assert.deepEqual(edited.roomTasks, [draft.roomTasks[1], roomDefaults(initial, 5)]);
  assert.equal(validScheduleDraft(edited, allowed, true), true);
  assert.equal(validScheduleDraft({ ...initial, rooms: [64] }, allowed, false), true);
  assert.equal(
    validScheduleDraft({ ...initial, rooms: [64], roomTasks: [roomDefaults(initial, 64)] }, allowed, true),
    false,
  );
  for (const invalid of [
    { ...draft, rooms: [2, 2] },
    { ...draft, rooms: [2, 3] },
    { ...draft, rooms: [4, 2] },
    { ...draft, time: '9:00' },
    { ...draft, days: Array(7).fill(false) },
    { ...draft, roomTasks: [] },
    { ...draft, roomTasks: [draft.roomTasks[0], { ...draft.roomTasks[1], wetness: 0 }] },
  ]) {
    assert.equal(validScheduleDraft(invalid, allowed, true), false);
  }
  const response = { supported: true, items: [], revision: 'v1' };
  assert.equal(d.decodeSchedules(response).roomCreationSettings, undefined);
  assert.equal(d.decodeSchedules({ ...response, roomCreationSettings: true }).roomCreationSettings, true);
  assert.equal(d.decodeSchedules({ ...response, roomCreationSettings: false }).roomCreationSettings, false);
  rejects(d.decodeSchedules, [{ ...response, roomCreationSettings: 'true' }]);
});

test('native shortcut editor capability and save receipts are decoded fail closed', () => {
  const raw = {
    status: 'online',
    shortcuts: [],
    writeSupported: true,
    writePending: false,
    trialEnabled: true,
    catalogueRevision: 'b'.repeat(64),
  };
  assert.deepEqual(d.decodeNativeShortcuts(raw), raw);
  rejects(d.decodeNativeShortcuts, [
    { ...raw, catalogueRevision: 'stale' },
    { ...raw, writeSupported: 'true' },
    { ...raw, trialEnabled: 1 },
  ]);
  assert.deepEqual(d.decodeNativeShortcutWrite({ status: 'verified', id: 32 }), { status: 'verified', id: 32 });
  assert.deepEqual(d.decodeNativeShortcutWrite({ status: 'pending', id: 32 }), { status: 'pending', id: 32 });
  rejects(d.decodeNativeShortcutWrite, [
    { status: 'accepted', id: 32 },
    { status: 'verified', id: 0 },
    { status: 'verified', id: 129 },
  ]);
  const detail = {
    shortcut: { id: 32, name: 'Kitchen', activity: 'idle' },
    mapId: '1',
    revision: 'c'.repeat(64),
    tasks: [[{ roomId: 1, mode: 'both', passes: 2, suction: 'turbo', wetness: 22, route: 'standard' }]],
  };
  assert.equal(d.decodeNativeShortcut({ ...detail, startSupported: true }).startSupported, true);
  assert.equal(
    nativeShortcutReady(
      { ...raw, shortcuts: [detail.shortcut] },
      { ...detail, startSupported: false, trialStart: true },
      32,
    ),
    false,
  );
  rejects(d.decodeNativeShortcut, [detail, { ...detail, startSupported: 'yes' }]);
});

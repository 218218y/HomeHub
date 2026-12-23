import test from 'node:test';
import assert from 'node:assert/strict';
import { stoppableDrying, yieldDrying } from '../apps/web/src/dryingYield.ts';
import {
  chosenZone,
  mapZone,
  readZonePreference,
  usableZones,
  waitFor,
  writeZonePreference,
  zoneAfterDrying,
  zoneBlocks,
  zoneCommand,
  zoneCovered,
  zoneHeld,
  zoneNeedsDecision,
  zoneNeedsUpdate,
  zoneStatus,
  zoneSupported,
} from '../apps/web/src/nativeShortcutZone.ts';
import { emptySnapshot } from '../packages/api-contracts/index.ts';

const map = { id: '7', revision: 'rev', noGo: [], rooms: [{ id: 1 }], bounds: [-1000, -1000, 1000, 1000] };
const entry = (id, patch = {}) => ({
  format: 2,
  id,
  name: id,
  mode: 'mop',
  sweepPasses: 1,
  settings: {},
  baseSignature: 'sig',
  strategy: null,
  calibration: { revision: 'rev', roomIds: [1], tableExclusion: [100, 100, 400, 400], marginMm: 20, mopPasses: 2 },
  ...patch,
});
const store = () => {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), values };
};

test('the saved geometry survives routine revisions and room changes but must fit the active floor', () => {
  const stale = entry('stale', {
    baseSignature: undefined,
    calibration: { ...entry('x').calibration, revision: 'older' },
  });
  assert.deepEqual(
    usableZones([entry('a'), stale, entry('b', { format: 1 })], map).map(item => item.id),
    ['a', 'stale'],
  );
  assert.deepEqual(usableZones([entry('a')], { ...map, bounds: [-100, -100, 200, 200] }), []);
  assert.deepEqual(usableZones([entry('a')], { ...map, revision: undefined }), []);
  assert.deepEqual(usableZones(undefined, map), []);
});

test('the remembered shortcut wins, otherwise the first one, and the zone is on by default', () => {
  const zones = [entry('a'), entry('b')];
  assert.equal(chosenZone(zones, { enabled: true, plan: 'b' }).id, 'b');
  // A zone that was chosen and is gone is not replaced by another one.
  assert.equal(chosenZone(zones, { enabled: true, plan: 'gone' }), undefined);
  assert.equal(chosenZone([], { enabled: true }), undefined);
  const notes = store();
  assert.deepEqual(readZonePreference('robot', notes), { enabled: true });
  writeZonePreference('robot', { enabled: false, plan: 'b' }, notes);
  assert.deepEqual(readZonePreference('robot', notes), { enabled: false, plan: 'b' });
  assert.deepEqual(readZonePreference('other', notes), { enabled: true });
  notes.values.set('dreame.nativeZone.robot', '{broken');
  assert.deepEqual(readZonePreference('robot', notes), { enabled: true });
});

test('a permanent no-go that holds the whole zone and its margin means nothing is added', () => {
  assert.equal(zoneCovered(entry('a'), map), false);
  assert.equal(zoneCovered(entry('a'), { ...map, noGo: [[80, 80, 420, 420]] }), true);
  assert.equal(zoneCovered(entry('a'), { ...map, noGo: [[90, 80, 420, 420]] }), false);
});

test('the hold is asked for only while this computer can make and release it, and trusted only when verified', () => {
  const ready = {
    ...emptySnapshot,
    coordinationArmed: true,
    mapHoldReady: true,
    mapHoldRelease: true,
    shortcutProtocol: 2,
  };
  assert.equal(zoneSupported(ready, true), true);
  assert.equal(zoneSupported(ready, false), false);
  assert.equal(zoneSupported({ ...ready, shortcutProtocol: undefined }, true), false);
  assert.equal(zoneSupported({ ...ready, mapHoldRelease: undefined }, true), false);
  assert.equal(zoneSupported({ ...ready, coordinationArmed: false }, true), false);
  assert.equal(
    zoneSupported(
      { ...ready, sharedRun: { id: 'r', state: 'review', stage: 0, total: 1, controlPaused: false } },
      true,
    ),
    false,
  );
  const run = {
    id: 'r',
    state: 'review',
    stage: 0,
    total: 1,
    controlPaused: false,
    mapHold: 'held',
    nativeHoldControl: true,
    mapHeld: true,
  };
  assert.equal(zoneHeld({ ...ready, sharedRun: run }, true, 'r'), true);
  assert.equal(zoneHeld({ ...ready, sharedRun: run }, false, 'r'), false);
  // A hold made by another request is not the one this page asked for.
  assert.equal(zoneHeld({ ...ready, sharedRun: run }, true, 'other'), false);
  for (const patch of [
    { mapHold: 'applying' },
    { nativeHoldControl: false },
    { mapHeld: false },
    { mapHold: 'removing' },
  ])
    assert.equal(zoneHeld({ ...ready, sharedRun: { ...run, ...patch } }, true, 'r'), false);
});

test('the zone request holds the map only, for one shortcut run, on the revision that was read', () => {
  const request = zoneCommand(map, entry('a'));
  assert.deepEqual(request, {
    kind: 'coordinatedShortcut',
    floor: '7',
    revision: 'rev',
    shortcut: entry('a'),
    overrides: {},
    mapOnly: true,
    releaseAfterCleaning: true,
  });
  assert.equal(zoneCommand({ ...map, revision: undefined }, entry('a')), undefined);
});

test('a zone that is already on the map is told apart by who it belongs to', () => {
  const run = {
    id: 'r',
    state: 'review',
    stage: 0,
    total: 1,
    controlPaused: false,
    mapHold: 'held',
    nativeHoldControl: true,
    mapHeld: true,
  };
  const live = { ...emptySnapshot, coordinationArmed: true, sharedRun: run };
  assert.equal(mapZone(live, true), 'manual');
  assert.equal(mapZone({ ...live, sharedRun: { ...run, forShortcut: true } }, true), 'shortcut');
  assert.equal(mapZone(live, false), 'changing');
  for (const patch of [
    { mapHold: 'applying' },
    { mapHold: 'removing' },
    { mapHeld: false },
    { nativeHoldControl: false },
  ])
    assert.equal(mapZone({ ...live, sharedRun: { ...run, ...patch } }, true), 'changing');
  assert.equal(mapZone({ ...live, sharedRun: null }, true), undefined);
  assert.equal(mapZone({ ...live, sharedRun: { ...run, mapHold: undefined } }, true), undefined);
});

test('a zone the person already added starts the shortcut as it is, and any other zone on the map waits', () => {
  const covered = { ...map, noGo: [[80, 80, 420, 420]] };
  const input = {
    preference: { enabled: true },
    plans: [entry('a')],
    failed: false,
    map: covered,
    supported: false,
    onMap: 'manual',
  };
  const status = patch => zoneStatus({ ...input, ...patch }).status;
  assert.equal(status({}), 'held');
  // The zone is on the map whether or not the saved list can be read.
  assert.equal(status({ plans: undefined }), 'held');
  assert.equal(status({ failed: true }), 'held');
  assert.equal(status({ plans: [] }), 'held');
  assert.equal(status({ preference: { enabled: false } }), 'heldOff');
  assert.equal(status({ map }), 'heldOther');
  assert.equal(status({ onMap: 'shortcut' }), 'heldShortcut');
  assert.equal(status({ onMap: 'changing', preference: { enabled: false } }), 'heldChanging');
  for (const kind of ['heldOff', 'heldOther', 'heldShortcut', 'heldChanging'])
    assert.equal(zoneBlocks(kind), true, kind);
  for (const kind of ['held', 'off', 'none', 'covered', 'ready', 'unavailable'])
    assert.equal(zoneBlocks(kind), false, kind);
  assert.equal(zoneNeedsDecision('held'), false);
});

test('waiting for the hold gives up at its limit and answers as soon as the condition holds', async () => {
  let calls = 0;
  assert.equal(await waitFor(() => ++calls === 3, 1000, undefined, 5), true);
  assert.equal(await waitFor(() => false, 30, undefined, 5), false);
});

test('a wait ends at once when its page goes away and never starts when already cancelled', async () => {
  const flight = new AbortController();
  const waiting = waitFor(() => false, 60_000, flight.signal, 5);
  setTimeout(() => flight.abort(), 20);
  assert.equal(await waiting, false);
  let checked = false;
  assert.equal(await waitFor(() => (checked = true), 1000, flight.signal, 5), false);
  assert.equal(checked, false);
});

test('only a zone that was asked for and can be applied adds anything; the rest of the cases are decided by the person', () => {
  const input = { preference: { enabled: true }, plans: [entry('a')], failed: false, map, supported: true };
  const status = patch => zoneStatus({ ...input, ...patch }).status;
  assert.equal(status({}), 'ready');
  assert.equal(status({ preference: { enabled: false } }), 'off');
  assert.equal(status({ plans: undefined }), 'loading');
  assert.equal(status({ failed: true }), 'error');
  assert.equal(status({ plans: [] }), 'none');
  assert.equal(status({ preference: { enabled: true, plan: 'gone' } }), 'missing');
  assert.equal(status({ supported: false }), 'unavailable');
  assert.equal(status({ map: { ...map, noGo: [[80, 80, 420, 420]] }, supported: false }), 'covered');
  assert.equal(status({ plans: [entry('a', { calibration: { ...entry('x').calibration, roomIds: [9] } })] }), 'ready');
  assert.equal(status({ map: { ...map, bounds: [-100, -100, 200, 200] } }), 'missing');
  // Switching the zone off wins over an unreadable list: the person decided already.
  assert.equal(status({ preference: { enabled: false }, failed: true }), 'off');
  for (const kind of ['loading', 'error', 'missing', 'unavailable']) assert.equal(zoneNeedsDecision(kind), true, kind);
  for (const kind of ['off', 'none', 'covered', 'ready']) assert.equal(zoneNeedsDecision(kind), false, kind);
});

test('a busy robot is told apart from a computer that cannot apply a zone', () => {
  const input = { preference: { enabled: true }, plans: [entry('a')], failed: false, map, supported: false };
  assert.equal(zoneStatus({ ...input, busy: true }).status, 'busy');
  assert.equal(zoneStatus({ ...input, busy: true, supported: true }).status, 'ready');
  assert.equal(zoneStatus({ ...input, busy: true, preference: { enabled: false } }).status, 'off');
  // Nothing can start on a busy robot, so going on without the zone is not offered.
  assert.equal(zoneNeedsDecision('busy'), false);
  const armed = { ...emptySnapshot, coordinationArmed: true };
  assert.equal(zoneNeedsUpdate(armed), false);
  assert.equal(zoneNeedsUpdate({ ...armed, coordinatedPlansReady: true }), true);
  assert.equal(zoneNeedsUpdate({ ...armed, mapHoldReady: true }), true);
});

const drying = {
  ...emptySnapshot,
  coordinationArmed: true,
  phase: 'stationBusy',
  stationStatus: 'stationDrying',
  station: ['stopDry'],
  workActive: true,
};

test('only pad drying that the robot offers to stop gives way to another action', () => {
  assert.equal(stoppableDrying(drying), true);
  for (const patch of [
    { stationStatus: 'stationWashing', station: ['stopWash'] },
    { station: [] },
    { phase: 'cleaning' },
    { cleaningJob: true },
  ])
    assert.equal(stoppableDrying({ ...drying, ...patch }), false);
  assert.equal(zoneAfterDrying(drying, true), true);
  assert.equal(zoneAfterDrying(drying, false), false);
  assert.equal(zoneAfterDrying({ ...drying, sharedRun: { id: 'r' } }, true), false);
});

test('the drying is stopped once and the next step waits until the robot is seen to be free', async () => {
  const limits = { stopLimitMs: 40, readyLimitMs: 40, stepMs: 5 };
  // The robot's reports advance with each look at them, so a loaded machine cannot run out the limit.
  const patient = { stopLimitMs: 10_000, readyLimitMs: 10_000, stepMs: 1 };
  let stops = 0,
    dryingReports = 0,
    busyReports = 0;
  const stop = async () => {
    stops++;
    return { id: 'x', status: 'accepted' };
  };
  assert.equal(
    await yieldDrying({
      ...patient,
      stop,
      drying: () => !stops || dryingReports++ < 3,
      ready: () => busyReports++ >= 3,
    }),
    'ready',
  );
  assert.equal(stops, 1);
  assert.ok(dryingReports > 3 && busyReports > 3, 'it waited for the drying to end and then for the robot to be free');
  assert.equal(await yieldDrying({ ...limits, stop, drying: () => false, ready: () => true }), 'ready');
  assert.equal(stops, 1, 'a drying that already ended is not stopped');
  assert.equal(
    await yieldDrying({ ...limits, stop: async () => undefined, drying: () => true, ready: () => true }),
    'stopFailed',
  );
  assert.equal(
    await yieldDrying({
      ...limits,
      stop: async () => ({ id: 'x', status: 'verified' }),
      drying: () => true,
      ready: () => true,
    }),
    'stopFailed',
  );
  assert.equal(await yieldDrying({ ...limits, stop, drying: () => false, ready: () => false }), 'notReady');
  assert.equal(
    await yieldDrying({ ...limits, stop, drying: () => false, ready: () => true, signal: AbortSignal.abort() }),
    'notReady',
  );
});

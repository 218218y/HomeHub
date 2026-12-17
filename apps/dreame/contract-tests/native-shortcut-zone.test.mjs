import test from 'node:test';
import assert from 'node:assert/strict';
import { chosenZone, readZonePreference, usableZones, waitFor, writeZonePreference, zoneCommand, zoneCovered, zoneHeld, zoneSupported } from '../apps/web/src/nativeShortcutZone.ts';
import { emptySnapshot } from '../packages/api-contracts/index.ts';

const map = { id: '7', revision: 'rev', noGo: [], rooms: [], bounds: [-1000, -1000, 1000, 1000] };
const entry = (id, patch = {}) => ({ format: 2, id, name: id, mode: 'mop', sweepPasses: 1, settings: {}, baseSignature: 'sig', strategy: null,
  calibration: { revision: 'rev', roomIds: [1], tableExclusion: [100, 100, 400, 400], marginMm: 20, mopPasses: 2 }, ...patch });
const store = () => { const values = new Map(); return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), values }; };

test('only shortcuts that still fit this map offer their zone', () => {
  const stale = entry('stale', { baseSignature: undefined, calibration: { ...entry('x').calibration, revision: 'older' } });
  assert.deepEqual(usableZones([entry('a'), stale, entry('b', { format: 1 })], map).map(item => item.id), ['a']);
  assert.deepEqual(usableZones([entry('a')], { ...map, revision: undefined }), []);
  assert.deepEqual(usableZones(undefined, map), []);
});

test('the remembered shortcut wins, otherwise the first one, and the zone is on by default', () => {
  const zones = [entry('a'), entry('b')];
  assert.equal(chosenZone(zones, { enabled: true, plan: 'b' }).id, 'b');
  assert.equal(chosenZone(zones, { enabled: true, plan: 'gone' }).id, 'a');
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
  const ready = { ...emptySnapshot, coordinationArmed: true, mapHoldReady: true, mapHoldRelease: true };
  assert.equal(zoneSupported(ready, true), true);
  assert.equal(zoneSupported(ready, false), false);
  assert.equal(zoneSupported({ ...ready, mapHoldRelease: undefined }, true), false);
  assert.equal(zoneSupported({ ...ready, coordinationArmed: false }, true), false);
  assert.equal(zoneSupported({ ...ready, sharedRun: { id: 'r', state: 'review', stage: 0, total: 1, controlPaused: false } }, true), false);
  const run = { id: 'r', state: 'review', stage: 0, total: 1, controlPaused: false, mapHold: 'held', nativeHoldControl: true, mapHeld: true };
  assert.equal(zoneHeld({ ...ready, sharedRun: run }, true), true);
  assert.equal(zoneHeld({ ...ready, sharedRun: run }, false), false);
  for (const patch of [{ mapHold: 'applying' }, { nativeHoldControl: false }, { mapHeld: false }, { mapHold: 'removing' }])
    assert.equal(zoneHeld({ ...ready, sharedRun: { ...run, ...patch } }, true), false);
});

test('the zone request holds the map only, for one shortcut run, on the revision that was read', () => {
  const request = zoneCommand(map, entry('a'));
  assert.deepEqual(request, { kind: 'coordinatedShortcut', floor: '7', revision: 'rev', shortcut: entry('a'), overrides: {},
    mapOnly: true, releaseAfterCleaning: true });
  assert.equal(zoneCommand({ ...map, revision: undefined }, entry('a')), undefined);
});

test('waiting for the hold gives up at its limit and answers as soon as the condition holds', async () => {
  let calls = 0;
  assert.equal(await waitFor(() => ++calls === 3, 1000, 5), true);
  assert.equal(await waitFor(() => false, 30, 5), false);
});

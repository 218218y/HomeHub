import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCleaningZone, cleaningZoneCommand } from '../apps/web/src/cleaningZones.ts';
import { livingKitchenCalibration } from '../apps/web/src/livingKitchenPlan.ts';
import { decodeLivingKitchenPreview } from '../packages/api-contracts/decode.ts';
import { maxCleaningZones } from '../packages/api-contracts/index.ts';

const a = [-1000, 0, -500, 1000], b = [0, 0, 500, 1000];
test('zone selection appends without replacing and enforces the application limit', () => {
  const first = appendCleaningZone([], a);
  const second = appendCleaningZone(first, b);
  assert.deepEqual(first, [a]);
  assert.deepEqual(second, [a, b]);
  assert.equal(appendCleaningZone(second, a), second);
  assert.equal(appendCleaningZone(second, [0, 0, 0, 5]), second);
  assert.equal(appendCleaningZone(second, [0, 0, Infinity, 5]), second);
  let full = [];
  for (let i = 0; i < maxCleaningZones; i++) full = appendCleaningZone(full, [i*200, 0, i*200+100, 100]);
  assert.equal(full.length, maxCleaningZones);
  assert.equal(appendCleaningZone(full, a), full);
});
test('command contains all retained areas and preserves the legacy single-zone format', () => {
  assert.deepEqual(cleaningZoneCommand([a,b], '5', 'r1', 2), { kind:'zone', mapId:'5', revision:'r1', passes:2, zones:[a,b] });
  assert.deepEqual(cleaningZoneCommand([b], '5', 'r1', 2), { kind:'zone', mapId:'5', revision:'r1', passes:2, zone:b });
});
const map = { id:'5', revision:'r1', bounds:[-2000,-2000,2000,2000], rooms:[{id:1},{id:6}] };
test('a draft binds the chosen rooms, exclusion, clearance and mop passes to the current revision', () => {
  for (const passes of [1,2]) {
    const plan = livingKitchenCalibration(map,a,30,passes);
    assert.deepEqual(plan.roomIds,[1,6]);
    assert.deepEqual(plan.tableExclusion,a);
    assert.notEqual(plan.tableExclusion,a);
    assert.equal(plan.mopPasses,passes);
    assert.equal(plan.marginMm,30);
    assert.equal(plan.revision,'r1');
  }
  assert.equal(livingKitchenCalibration({...map,revision:undefined},a,0,1),undefined);
  assert.equal(livingKitchenCalibration({...map,rooms:[{id:1},{id:5}]},a,0,1),undefined);
  assert.equal(livingKitchenCalibration(map,a,1001,1),undefined);
  assert.equal(livingKitchenCalibration(map,a,-1,1),undefined);
});
test('the bridge preview carries separate coverage and has no action to start a task', () => {
  const stage = { path:'M0 0h100v50h-100Z',minimumZones:5 };
  const payload = { preview:{exclusion:a,sweep:stage,mop:stage,zoneLimit:4}, saved:null };
  assert.deepEqual(decodeLivingKitchenPreview(payload), payload);
  assert.throws(() => decodeLivingKitchenPreview({...payload,preview:{...payload.preview,zoneLimit:0}}));
  assert.throws(() => decodeLivingKitchenPreview({...payload,saved:{format:3,id:'x',calibration:{}}}));
});

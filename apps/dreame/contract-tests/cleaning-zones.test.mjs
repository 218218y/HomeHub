import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCleaningZone, cleaningZoneCommand } from '../apps/web/src/cleaningZones.ts';
import { draftLivingKitchenPlan } from '../apps/web/src/livingKitchenPlan.ts';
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
const map = { id:'5', revision:'r1', bounds:[-2000,-2000,2000,2000], rooms:[{id:1},{id:5}] };
test('the unqualified preset contains separate sweep and slow mop stages only', () => {
  for (const passes of [1,2]) {
    const plan = draftLivingKitchenPlan('robot',map,a,passes);
    assert.equal(plan.status,'requiresQualification');
    assert.deepEqual(plan.roomIds,[1,5]);
    assert.deepEqual(plan.tableExclusion,a);
    assert.notEqual(plan.tableExclusion,a);
    assert.deepEqual(plan.stages,[{mode:'sweep',passes:1},{mode:'mop',passes,route:'slow'}]);
    assert.equal(plan.revision,'r1');
  }
  assert.throws(() => draftLivingKitchenPlan('demo',map,a,1));
  assert.throws(() => draftLivingKitchenPlan('robot',{...map,revision:undefined},a,1));
  assert.throws(() => draftLivingKitchenPlan('robot',{...map,rooms:[{id:1}]},a,1));
  assert.throws(() => draftLivingKitchenPlan('robot',map,[-3000,0,-1000,100],1));
  assert.throws(() => draftLivingKitchenPlan('robot',map,a,3));
});

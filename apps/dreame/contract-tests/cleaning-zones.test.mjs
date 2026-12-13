import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCleaningZone, cleaningZoneCommand } from '../apps/web/src/cleaningZones.ts';
import { edgeCenter, resizeExclusion } from '../apps/web/src/exclusionResize.ts';
import { mapTransform } from '../packages/map-renderer/transform.ts';
import { livingKitchenCalibration } from '../apps/web/src/livingKitchenPlan.ts';
import { decodeLivingKitchenPreview, decodeExclusionRun, decodeSavedLivingKitchen } from '../packages/api-contracts/decode.ts';
import { shortcutLevels, shortcutStartLevels, shortcutStages } from '../apps/web/src/shortcutLevels.ts';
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
const map = { id:'5', revision:'r1', bounds:[-2000,-2000,2000,2000], rooms:[{id:1},{id:5},{id:6}] };
test('a draft binds arbitrary unique selected rooms, clearance, passes and revision', () => {
  for (const passes of [1,2]) {
    const plan = livingKitchenCalibration(map,a,30,passes,[1,5]);
    assert.deepEqual(plan.roomIds,[1,5]);
    assert.deepEqual(plan.tableExclusion,a);
    assert.notEqual(plan.tableExclusion,a);
    assert.equal(plan.mopPasses,passes);
    assert.equal(plan.marginMm,30);
    assert.equal(plan.revision,'r1');
  }
  assert.ok(livingKitchenCalibration(map,a,0,1,[6]));
  for (const rooms of [[],[1,1],[7],[0]]) assert.equal(livingKitchenCalibration(map,a,0,1,rooms),undefined);
  assert.equal(livingKitchenCalibration({...map,revision:undefined},a,0,1,[1]),undefined);
  assert.equal(livingKitchenCalibration(map,a,1001,1,[1]),undefined);
  assert.equal(livingKitchenCalibration(map,a,-1,1,[1]),undefined);
  assert.equal(livingKitchenCalibration(map,a,0,3,[1]),undefined);
});
test('preview distinguishes executable exact zones, verified native restriction and blocked coverage', () => {
  const stage = { path:'M0 0h100v50h-100Z',minimumZones:61,zones:null };
  const calibration = livingKitchenCalibration(map,a,30,2,[1,5]);
  const shortcut = {format:2,id:'x',name:'test',mode:'mop',strategy:'rooms',calibration};
  const payload = { preview:{exclusion:a,sweep:stage,mop:stage,zoneLimit:4,nativeRooms:true}, saved:[shortcut] };
  assert.deepEqual(decodeLivingKitchenPreview(payload), payload);
  assert.deepEqual(decodeLivingKitchenPreview({...payload,preview:null}), {...payload,preview:null});
  assert.throws(() => decodeLivingKitchenPreview({...payload,preview:{...payload.preview,zoneLimit:0}}));
  assert.throws(() => decodeLivingKitchenPreview({...payload,saved:[{...shortcut,format:3}]}));
  assert.throws(() => decodeLivingKitchenPreview({...payload,saved:[shortcut,shortcut]}));
  assert.throws(() => decodeLivingKitchenPreview({...payload,saved:[{...shortcut,calibration:{...calibration,roomIds:[1,1]}}]}));
  assert.throws(() => decodeLivingKitchenPreview({...payload,preview:{...payload.preview,sweep:{...stage,zones:[a,a,a,a,a]}}}));
});

test('saved sequences preserve independent vacuum and mop passes and reject malformed workflow phases', () => {
  const calibration = livingKitchenCalibration(map,a,30,2,[1,5]);
  const shortcut = {format:2,id:'sequence',name:'test',mode:'mop',strategy:null,calibration,sweepPasses:1,baseSignature:'sig'};
  assert.deepEqual(decodeSavedLivingKitchen([shortcut]), [shortcut]);
  assert.throws(() => decodeSavedLivingKitchen([{...shortcut,sweepPasses:3}]));
  for (const phase of ['idle','preparing','sweeping','mopping','restoring','recovery','completed','interrupted']) {
    assert.deepEqual(decodeExclusionRun({phase}),{phase});
  }
  assert.throws(() => decodeExclusionRun({phase:'finished'}));
});


test('exclusion settings preserve explicit levels, default legacy fields and verified manual state', () => {
  const calibration = livingKitchenCalibration(map,a,30,2,[1,5]);
  const shortcut = {format:2,id:'sequence',name:'test',mode:'mop',strategy:null,calibration,sweepPasses:1,baseSignature:'sig'};
  const settings = {suction:'strong',route:'slow',wetness:24};
  assert.deepEqual(decodeSavedLivingKitchen([{...shortcut,settings}]),[{...shortcut,settings}]);
  assert.deepEqual(decodeSavedLivingKitchen([{...shortcut,settings:{suction:null,route:null,water:'medium',wetness:null}}])[0].settings,{water:'medium'});
  for (const invalid of [{suction:'unknown'},{route:'unknown'},{wetness:0},{wetness:33},{wetness:1.5},{water:'high',wetness:20}]) {
    assert.throws(() => decodeSavedLivingKitchen([{...shortcut,settings:invalid}]));
  }
  const held = {phase:'held',floor:'5',plan:'sequence',restriction:'active'};
  assert.deepEqual(decodeExclusionRun(held),held);
  assert.throws(() => decodeExclusionRun({...held,restriction:'maybe'}));
  assert.throws(() => decodeExclusionRun({phase:'held',restriction:'active'}));
  assert.throws(() => decodeSavedLivingKitchen([{...shortcut,mode:'sweep'}]));
});


test('exclusion resize changes only one edge, clamps at the floor and never inverts', () => {
  const bounds = [-500,-400,500,400], limits = [-900,-800,900,800];
  assert.deepEqual(resizeExclusion(bounds,0,[-200,200],limits),[-700,-400,500,400]);
  assert.deepEqual(resizeExclusion(bounds,1,[200,-200],limits),[-500,-600,500,400]);
  assert.deepEqual(resizeExclusion(bounds,2,[-200,200],limits),[-500,-400,300,400]);
  assert.deepEqual(resizeExclusion(bounds,3,[200,200],limits),[-500,-400,500,600]);
  assert.deepEqual(resizeExclusion(bounds,0,[2000,0],limits),[400,-400,500,400]);
  assert.deepEqual(resizeExclusion(bounds,3,[0,2000],limits),[-500,-400,500,800]);
  assert.equal(resizeExclusion(bounds,2,[0,200],limits),bounds);
  assert.equal(resizeExclusion(bounds,2,[NaN,0],limits),bounds);
  assert.deepEqual(bounds,[-500,-400,500,400]);
});
test('each handle follows the same world edge after rotation, zoom and pan', () => {
  const bounds = [-500,-400,500,400], limits = [-900,-800,900,800];
  for (const angle of [0,90,180,270]) for (const zoom of [1,2.5]) {
    const tf = mapTransform(limits,angle,[640,480],zoom,[35,-20]);
    for (const edge of [0,1,2,3]) {
      const a = edgeCenter(bounds,edge), screen = tf.worldToScreen(a);
      const delta = edge % 2 ? [0,120] : [120,0];
      const end = tf.worldToScreen([a[0]+delta[0],a[1]+delta[1]]);
      const startWorld = tf.screenToWorld(screen), endWorld = tf.screenToWorld(end);
      assert.deepEqual(resizeExclusion(bounds,edge,[endWorld[0]-startWorld[0],endWorld[1]-startWorld[1]],limits),resizeExclusion(bounds,edge,delta,limits));
    }
  }
});


test('shortcut levels are per-run, respect stage defaults and never mutate saved settings', () => {
  const entry = { mode:'mop', sweepPasses:1, settings:{suction:'strong',route:'slow',wetness:24} };
  assert.deepEqual(shortcutLevels(entry), {suction:'strong',route:'slow'});
  assert.deepEqual(shortcutLevels(entry,{suction:'quiet',route:'quick'}), {suction:'quiet',route:'quick'});
  assert.deepEqual(shortcutStartLevels(entry,{suction:'quiet',route:'quick'}), {suction:'quiet',route:'quick'});
  assert.deepEqual(shortcutStartLevels(entry,{suction:'strong',route:'slow'}), {});
  assert.deepEqual(shortcutStartLevels(entry), {});
  assert.deepEqual(entry.settings,{suction:'strong',route:'slow',wetness:24});
  const sweep = {...entry,mode:'sweep',sweepPasses:undefined};
  const mop = {...entry,sweepPasses:undefined};
  assert.deepEqual(shortcutStages(sweep),{sweep:true,mop:false});
  assert.deepEqual(shortcutStartLevels(sweep,{suction:'quiet',route:'quick'}),{suction:'quiet'});
  assert.deepEqual(shortcutStartLevels(mop,{suction:'quiet',route:'quick'}),{route:'quick'});
  const legacy = {...entry,settings:undefined};
  assert.deepEqual(shortcutLevels(legacy),{suction:undefined,route:'slow'});
  assert.deepEqual(shortcutStartLevels(legacy,{suction:'standard'}),{suction:'standard'});
});

test('shortcut-level override support requires an explicit boolean capability', () => {
  const status = {phase:'idle',restriction:'inactive'};
  assert.equal(decodeExclusionRun(status).levelOverrides,undefined);
  assert.equal(decodeExclusionRun({...status,levelOverrides:true}).levelOverrides,true);
  assert.equal(decodeExclusionRun({...status,levelOverrides:false}).levelOverrides,false);
  assert.throws(() => decodeExclusionRun({...status,levelOverrides:'true'}));
});

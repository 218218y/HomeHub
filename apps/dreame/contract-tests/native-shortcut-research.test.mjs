import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareCaptures } from '../scripts/compare-native-shortcut-captures.mjs';

const baseline = () => ({schemaVersion: 1, capturedAtUnixMs: 100, model: 'test-model', firmware: 'test-firmware',
  localDeviceId: 'test-device', targetName: 'HH-RESEARCH', targetId: null, catalogue: [], bindings: [], detail: null});
const created = () => ({...baseline(), capturedAtUnixMs: 200, targetId: 32,
  catalogue: [{id:32, name:'private-test-name'}], bindings: [{id:32,mapId:1}], detail: [[[1,1,3,1,0,33]]]});

test('research comparison identifies creation without exposing the name or payload', () => {
  const diff = compareCaptures(baseline(), created());
  assert.equal(diff.targetChange, 'createdOrNamed');
  assert.deepEqual(diff.changes.map(c => c.path), ['/catalogueById/32', '/bindingsById/32', '/detail']);
  assert.ok(!JSON.stringify(diff).includes('private-test-name'));
});

test('research comparison preserves room and stage order and distinguishes null from absent', () => {
  const before = created();
  const after = structuredClone(before); after.capturedAtUnixMs++;
  after.detail[0][0][3] = 2;
  after.catalogue[0].state = null;
  assert.deepEqual(compareCaptures(before, after).changes, [
    {path:'/catalogueById/32/state',change:'added'}, {path:'/detail/0/0/3',change:'changed'},
  ]);
  after.detail = [[[2,1,3,1,0,33]], [[1,1,3,1,0,33]]];
  assert.ok(compareCaptures(before, after).changes.some(c => c.path === '/detail/1'));
});

test('research comparison refuses ambiguous or cross-device evidence', () => {
  const before = created();
  const later = {...before,capturedAtUnixMs: 300};
  for (const changes of [{firmware:'other'}, {localDeviceId:'other'}, {capturedAtUnixMs:100},
    {catalogue:[before.catalogue[0],before.catalogue[0]]}, {targetId:99}, {targetId:null}]) {
    assert.throws(() => compareCaptures(before,{...later,...changes}));
  }
});

test('research comparison distinguishes catalogue reorder from field changes', () => {
  const before = created(); before.catalogue.push({id:33,name:'other'});
  const after = structuredClone(before); after.capturedAtUnixMs++; after.catalogue.reverse();
  assert.deepEqual(compareCaptures(before,after).changes,[{path:'/catalogueOrder',change:'changed'}]);
});

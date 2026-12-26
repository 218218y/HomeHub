import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareCaptures } from '../scripts/compare-native-shortcut-captures.mts';

const baseline = () => ({
  schemaVersion: 1,
  capturedAtUnixMs: 100,
  model: 'test-model',
  firmware: 'test-firmware',
  localDeviceId: 'test-device',
  targetName: 'HH-RESEARCH',
  targetId: null,
  catalogue: [],
  bindings: [],
  detail: null,
});
const created = () => ({
  ...baseline(),
  capturedAtUnixMs: 200,
  targetId: 32,
  catalogue: [{ id: 32, name: 'private-test-name' }],
  bindings: [{ id: 32, mapId: 1 }],
  detail: [[[1, 1, 3, 1, 0, 33]]],
});

test('research comparison identifies creation without exposing the name or payload', () => {
  const diff = compareCaptures(baseline(), created());
  assert.equal(diff.targetChange, 'createdOrNamed');
  assert.deepEqual(
    diff.changes.map(c => c.path),
    ['/catalogueById/32', '/bindingsById/32', '/detail'],
  );
  assert.ok(!JSON.stringify(diff).includes('private-test-name'));
});

test('research comparison preserves room and stage order and distinguishes null from absent', () => {
  const before = created();
  const after = structuredClone(before);
  after.capturedAtUnixMs++;
  after.detail[0][0][3] = 2;
  after.catalogue[0].state = null;
  assert.deepEqual(compareCaptures(before, after).changes, [
    { path: '/catalogueById/32/state', change: 'added' },
    { path: '/detail/0/0/3', change: 'changed' },
  ]);
  after.detail = [[[2, 1, 3, 1, 0, 33]], [[1, 1, 3, 1, 0, 33]]];
  assert.ok(compareCaptures(before, after).changes.some(c => c.path === '/detail/1'));
});

test('research comparison refuses ambiguous or cross-device evidence', () => {
  const before = created();
  const later = { ...before, capturedAtUnixMs: 300 };
  for (const changes of [
    { firmware: 'other' },
    { localDeviceId: 'other' },
    { capturedAtUnixMs: 100 },
    { catalogue: [before.catalogue[0], before.catalogue[0]] },
    { targetId: 99 },
    { targetId: null },
  ]) {
    assert.throws(() => compareCaptures(before, { ...later, ...changes }));
  }
});

test('research comparison distinguishes catalogue reorder from field changes', () => {
  const before = created();
  before.catalogue.push({ id: 33, name: 'other' });
  const after = structuredClone(before);
  after.capturedAtUnixMs++;
  after.catalogue.reverse();
  assert.deepEqual(compareCaptures(before, after).changes, [{ path: '/catalogueOrder', change: 'changed' }]);
});

// Editor contracts: mixed values remain UI-only, source identities survive
// reordering, and copying a stage creates a new canonical stage.
import {
  appendNativeRooms,
  changeNativeMode,
  commonNativeValue,
  defaultNativeRoom,
  duplicateNativeStage,
  nativeRoomEncodable,
  nativeStagesValid,
  sameNativeStages,
} from '../apps/web/src/nativeShortcutDraft.ts';

test('bulk room selection retains order and settings without duplicate IDs', () => {
  const selected = [{ ...defaultNativeRoom(2), suction: 'strong', passes: 2 }];
  const all = appendNativeRooms(selected, [1, 2, 3, 1]);
  assert.deepEqual(
    all.map(room => room.roomId),
    [2, 1, 3],
  );
  assert.ok(all.every(room => room.suction === 'strong' && room.passes === 2));
  assert.equal(selected.length, 1);
  const mixed = [{ ...all[0], passes: 1 }, all[1]];
  assert.equal(commonNativeValue(mixed, 'passes'), '');
  assert.deepEqual(appendNativeRooms(mixed, [4])[2], defaultNativeRoom(4));
});

test('changing mode preserves unrelated settings and enforces mode-specific mop fields', () => {
  const sweep = { ...defaultNativeRoom(2), suction: 'turbo', passes: 3 };
  const mop = changeNativeMode(sweep, 'mop');
  assert.deepEqual(mop, { ...sweep, mode: 'mop', wetness: 16, route: 'standard' });
  const slow = { ...mop, route: 'slow' };
  assert.equal(changeNativeMode(slow, 'mop'), slow);
  assert.deepEqual(changeNativeMode(slow, 'both'), { ...slow, mode: 'both', route: 'standard' });
  assert.deepEqual(changeNativeMode(slow, 'sweep'), sweep);
});

test('duplicate stages are independent and never duplicate the original source identity', () => {
  const original = { source: 0, rooms: [defaultNativeRoom(2)] };
  const duplicate = duplicateNativeStage(original);
  assert.deepEqual(duplicate, { rooms: original.rooms });
  assert.notEqual(duplicate.rooms[0], original.rooms[0]);
  assert.equal(nativeStagesValid([original, duplicate], [original], [2]), true);
  assert.equal(nativeStagesValid([original, original], [original], [2]), false);
  assert.equal(sameNativeStages([original], [duplicate]), false);
  assert.equal(sameNativeStages([original], [{ ...original, rooms: [{ ...original.rooms[0] }] }]), true);
});

test('stage validation preserves unchanged legacy rows but rejects invalid new or edited rows', () => {
  const legacy = { ...changeNativeMode(defaultNativeRoom(1), 'both'), route: 'slow' };
  const original = { source: 0, rooms: [legacy] };
  assert.equal(nativeRoomEncodable(legacy), false);
  assert.equal(nativeStagesValid([original], [original], [1]), true);
  assert.equal(nativeStagesValid([duplicateNativeStage(original)], [original], [1]), false);
  assert.equal(nativeStagesValid([{ ...original, rooms: [{ ...legacy, passes: 2 }] }], [original], [1]), false);
  assert.equal(nativeStagesValid([{ rooms: [defaultNativeRoom(2)] }], [], [1]), false);
  assert.equal(nativeStagesValid([{ rooms: [] }], [], [1]), false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { storageRequest } from '../device-settings.mts';
import { recordingIndexKey } from '../recording-catalog-service.mts';

test('card confirmation binds the action to the account, camera, lens and sampled capacity', () => {
  const target = { group: 'physical', did: 'cam', lens: '0', model: 'model', xiaomiAccount: 'account' };
  const grant = {
    source: recordingIndexKey(target, undefined),
    group: 'physical',
    ticket: 'issued',
    actions: ['format', 'localStorage', 'recordingMode'],
    modes: ['continuous', 'motion'],
    ends: 30,
    total: 128000,
  };
  const format = { action: 'format', ticket: 'issued', confirmation: 'פרמוט' };
  assert.deepEqual(storageRequest(format, grant, target, 1), { action: 'format', capacity: 128000 });
  for (const changed of [{ did: 'other' }, { lens: '1' }, { xiaomiAccount: 'other' }]) {
    assert.equal(storageRequest(format, grant, { ...target, ...changed }, 1), undefined);
  }
  assert.equal(storageRequest(format, grant, target, 30), undefined);
  assert.equal(storageRequest({ ...format, confirmation: 'yes' }, grant, target, 1), undefined);
  assert.equal(storageRequest({ ...format, capacity: 7 }, grant, target, 1), undefined);
  assert.equal(
    storageRequest({ action: 'restart', ticket: 'issued', confirmation: 'restart' }, grant, target, 1),
    undefined,
  );
  assert.deepEqual(
    storageRequest({ action: 'localStorage', ticket: 'issued', expected: true, value: false }, grant, target, 1),
    { action: 'localStorage', expected: true, value: false },
  );
  const mode = (expected, value) =>
    storageRequest({ action: 'recordingMode', ticket: 'issued', expected, value }, grant, target, 1);
  assert.deepEqual(mode('continuous', 'motion'), { action: 'recordingMode', expected: 'continuous', value: 'motion' });
  assert.equal(mode('continuous', 'off'), undefined, 'a mode this model does not name');
  assert.equal(mode(0, 1), undefined, 'a number instead of a name');
  // A damaged card reports no capacity, and the camera compares that too.
  assert.deepEqual(storageRequest(format, { ...grant, total: undefined }, target, 1), {
    action: 'format',
    capacity: 0,
  });
});

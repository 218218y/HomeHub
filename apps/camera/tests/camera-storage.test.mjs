import assert from 'node:assert/strict';
import test from 'node:test';
import { storageRequest, validSettingsReply, validSettingChange } from '../device-settings.mts';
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

test('advanced controls require an observed inactive feature and a qualified option', () => {
  for (const [setting, guard, expected, value, label, other] of [
    ['cruiseMode', 'cruiseActive', 0, 1, 'panorama', 'waypoints'],
    ['cruiseMinutes', 'cruiseActive', 10, 15, 'minutes', 'minutes'],
    ['warningPattern', 'warningActive', 1, 3, 'slowFlash', 'steady'],
    ['zoneOutline', 'zoneActive', true, false, null, null],
  ]) {
    const options = label
      ? {
          [setting]: [
            { value: expected, label },
            { value, label: other },
          ],
        }
      : {};
    const reply = { values: { [setting]: expected }, writable: [setting], options };
    assert.equal(validSettingChange({ setting, expected, ...(label ? { value } : { on: value }) }), true);
    assert.equal(validSettingChange({ setting: guard, expected: false, on: true }), guard === 'zoneActive');
    assert.equal(validSettingsReply(reply), false);
    reply.values[guard] = true;
    assert.equal(validSettingsReply(reply), false);
    reply.values[guard] = false;
    assert.equal(validSettingsReply(reply), true);
  }
});

test('dual camera fence switches and cry levels keep separate value types', () => {
  const values = { fenceEntry: true, fenceExit: false, fenceOutline: false, crySensitivity: 0 };
  const options = { crySensitivity: ['low', 'medium', 'high'].map((label, value) => ({ value, label })) };
  assert.equal(validSettingsReply({ values, options, writable: Object.keys(values) }), true);
  assert.equal(validSettingChange({ setting: 'crySensitivity', expected: 0, value: 3 }), false);
  assert.equal(validSettingChange({ setting: 'crySensitivity', expected: 0, value: 2 }), true);
  assert.equal(validSettingChange({ setting: 'fenceEntry', expected: true, on: false }), true);
  assert.equal(validSettingChange({ setting: 'fenceExit', expected: true, value: 0 }), false);
});

test('a grouped detection request cannot contain power, storage, empty or non-boolean changes', () => {
  const change = { setting: 'ruleDetection', expected: 'do', value: { surveillance: false } };
  assert.equal(validSettingChange(change), true);
  for (const value of [{}, { power: false }, { localStorage: false }, { humanTracking: 0 }, { surveillance: null }])
    assert.equal(validSettingChange({ ...change, value }), false);
  assert.equal(validSettingChange({ ...change, expected: 'other' }), false);
});

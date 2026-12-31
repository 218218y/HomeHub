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
    assert.equal(validSettingChange({ setting: guard, expected: false, on: true }), false);
    assert.equal(validSettingsReply(reply), false);
    reply.values[guard] = true;
    assert.equal(validSettingsReply(reply), false);
    reply.values[guard] = false;
    assert.equal(validSettingsReply(reply), true);
  }
});

test('preset controls accept only a camera-bound selection or a short replacement name', () => {
  const expected = { id: 8, name: 'שער', active: false, revision: 'b'.repeat(64) };
  const request = { setting: 'position', expected, value: null };
  assert.ok(validSettingChange(request));
  assert.ok(validSettingChange({ ...request, value: 'כניסה' }));
  for (const value of [8, '', {}, 'a'.repeat(49)]) assert.equal(validSettingChange({ ...request, value }), false);
  assert.equal(validSettingChange({ ...request, expected: { ...expected, id: 0 } }), false);
  const reply = { values: {}, writable: [], observations: { presets: [expected] } };
  assert.ok(validSettingsReply(reply));
  reply.observations.presets.push(expected);
  assert.equal(validSettingsReply(reply), false);
});

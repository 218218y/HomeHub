import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeControlTicket,
  decodeLocateResult,
  decodePowerState,
  decodePresentation,
} from '../public/camera-http.js';

const unusable = [null, undefined, [], {}, 'ok', { error: 'cameraBusy' }];

test('a power reply is usable only with an explicit state', () => {
  assert.deepEqual(decodePowerState({ on: false, verifiedAt: '2026-12-16T10:00:00Z' }), { on: false });
  for (const value of [...unusable, { on: 'false' }, { on: 0 }]) assert.throws(() => decodePowerState(value));
});

test('a control ticket must have the form the service issues', () => {
  assert.equal(decodeControlTicket({ ticket: 'a'.repeat(48) }), 'a'.repeat(48));
  for (const value of [...unusable, { ticket: '' }, { ticket: 'undefined' }, { ticket: 7 }])
    assert.throws(() => decodeControlTicket(value));
});

test('a lookup reopens a rejected camera only on an explicit address change', () => {
  assert.deepEqual(decodeLocateResult({ changed: true, addressChanged: false }), {
    changed: true,
    addressChanged: false,
    retryInMs: undefined,
  });
  assert.equal(
    decodeLocateResult({ status: 'deferred', changed: false, addressChanged: false, retryInMs: 5000 }).retryInMs,
    5000,
  );
  for (const value of [...unusable, { changed: 1, addressChanged: 'yes' }, { changed: true }])
    assert.throws(() => decodeLocateResult(value));
});

test('saved labels are applied only when both are text', () => {
  assert.deepEqual(decodePresentation({ alias: 'כניסה', room: '' }), { alias: 'כניסה', room: '' });
  for (const value of [...unusable, { alias: 'כניסה' }, { alias: 1, room: '' }])
    assert.throws(() => decodePresentation(value));
});

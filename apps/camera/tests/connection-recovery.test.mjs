import test from 'node:test';
import assert from 'node:assert/strict';
import { backgroundConnectionRecovery } from '../connection-recovery.mjs';
import { canAutoLocate, canVerifyRejectedAddress, verifiedAddressRetry, groupLocationInProgress } from '../public/live-policy.js';

test('background authentication cooldown covers both lenses but not other cameras or accounts', () => {
  let time = 1000;
  const recovery = backgroundConnectionRecovery({ now: () => time });
  const motor = { group: 'a', xiaomiAccount: 'account', lens: '0' };
  const fixed = { ...motor, lens: '1' };
  const other = { ...motor, group: 'b' };
  const otherAccount = { ...motor, xiaomiAccount: 'other' };
  recovery.failed(motor, 'deviceAuthentication');
  assert.equal(recovery.retryAt(fixed), 121000);
  assert.equal(recovery.retryAt(other), 0);
  assert.equal(recovery.retryAt(otherAccount), 0);
  time += 1000;
  recovery.failed(fixed, 'transport');
  assert.equal(recovery.retryAt(motor), 121000, 'transport must not shorten authentication cooldown');
  recovery.authenticated(fixed);
  assert.equal(recovery.retryAt(motor), 0);
  recovery.failed(motor, 'profileSignIn');
  time += 120000;
  assert.equal(recovery.retryAt(fixed), 0);
});

test('background cooldown is bounded and does not treat an ordinary catalogue error as authentication', () => {
  const recovery = backgroundConnectionRecovery({ now: () => 1000, capacity: 2 });
  recovery.failed({ group: 'a' }, 'archiveCatalogInvalid');
  assert.equal(recovery.retryAt({ group: 'a' }), 0);
  for (const group of ['a', 'b', 'c']) recovery.failed({ group }, 'transport');
  assert.equal(recovery.retryAt({ group: 'a' }), 0);
  assert.equal(recovery.retryAt({ group: 'b' }), 31000);
  assert.equal(recovery.retryAt({ group: 'c' }), 31000);
});

test('automatic address discovery never competes with an active or opening sibling and fences starts during recovery', () => {
  const camera = { features: { group: 'dual' }, wanted: true };
  const peer = { features: { group: 'dual' } };
  for (const state of ['player', 'mounting', 'locating']) {
    assert.equal(canAutoLocate(camera, [camera, { ...peer, [state]: true }]), false);
  }
  assert.equal(canAutoLocate(camera, [camera, { ...peer, wanted: true }]), true);
  assert.equal(groupLocationInProgress(camera, [camera, { ...peer, locating: true }]), true);
  assert.equal(groupLocationInProgress(camera, [camera, { ...peer, wanted: true }]), false);
  assert.equal(groupLocationInProgress(camera, [camera, { features: { group: 'other' }, locating: true }]), false);
  assert.equal(canAutoLocate(camera, [camera, { features: { group: 'other' }, wanted: true }]), true);
});


test('a rejected camera can verify its address once without reopening an unchanged address or active sibling', () => {
  const camera = { features: { group: 'dual' }, authAddressBlocked: true, wanted: true };
  const peer = { features: { group: 'dual' }, authAddressBlocked: true, wanted: true };
  const other = { features: { group: 'other' }, authAddressBlocked: true, wanted: true };
  assert.equal(canVerifyRejectedAddress(camera, [camera, peer, other], 100), true);
  assert.equal(canVerifyRejectedAddress(camera, [camera, { ...peer, player: {} }], 100), false);
  assert.equal(canVerifyRejectedAddress(camera, [camera, { ...peer, mounting: true }], 100), false);
  assert.equal(canVerifyRejectedAddress(camera, [camera, { ...peer, nextLocateAt: 200 }], 100), false);
  assert.deepEqual(verifiedAddressRetry(camera, [camera, peer, other], false), []);
  assert.deepEqual(verifiedAddressRetry(camera, [camera, peer, other], undefined), []);
  assert.deepEqual(verifiedAddressRetry(camera, [camera, peer, other], true), [camera, peer]);
  assert.deepEqual(verifiedAddressRetry(camera, [camera, { ...peer, authAddressBlocked: false }, other], true), [camera]);
});

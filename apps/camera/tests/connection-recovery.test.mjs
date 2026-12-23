import test from 'node:test';
import assert from 'node:assert/strict';
import { addressLookupGate, backgroundConnectionRecovery } from '../connection-recovery.mjs';
import {
  canAutoLocate,
  canVerifyRejectedAddress,
  verifiedAddressRetry,
  repairedEnginePeers,
  groupLocationInProgress,
  shouldLocateAfterTransport,
  reserveAddressLookup,
  reserveCatalogConnectionRetry,
  nativeStablePlaybackMs,
} from '../public/live-policy.js';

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
  assert.deepEqual(verifiedAddressRetry(camera, [camera, { ...peer, authAddressBlocked: false }, other], true), [
    camera,
  ]);
});

test('short successful pictures do not qualify as a stable native connection and do not justify address discovery', () => {
  assert.ok(nativeStablePlaybackMs > 25000);
  const camera = { features: { group: 'dual' } };
  const peer = { features: { group: 'dual' } };
  const other = { features: { group: 'other' } };
  const all = [camera, peer, other];
  assert.equal(shouldLocateAfterTransport(camera, all, 100, 'transport', 0), false);
  assert.equal(shouldLocateAfterTransport(camera, all, 100, 'transport', 1000), false);
  assert.equal(shouldLocateAfterTransport(camera, all, 100, 'liveReadTimeout', null), false);
  assert.equal(shouldLocateAfterTransport(camera, all, 100, 'transport', null), true);
  reserveAddressLookup(camera, all, 120100);
  assert.equal(canAutoLocate(peer, all, 100), false);
  assert.equal(canVerifyRejectedAddress(peer, all, 100), false);
  assert.equal(canAutoLocate(other, all, 100), true);
  assert.equal(canAutoLocate(peer, all, 120100), true);
  reserveAddressLookup(peer, all, 1000);
  assert.equal(camera.nextLocateAt, 120100);
  assert.equal(other.nextLocateAt, undefined);
  reserveCatalogConnectionRetry(camera, all, 90000);
  reserveCatalogConnectionRetry(peer, all, 50000);
  assert.equal(peer.catalogIdleAfter, 90000);
  assert.equal(camera.catalogIdleAfter, 90000);
  assert.equal(other.catalogIdleAfter, undefined);
});

test('server locate gate reserves once per physical group and returns the remaining cooldown', () => {
  let now = 0;
  const gate = addressLookupGate({ now: () => now });
  assert.equal(gate.remaining('dual'), 0);
  assert.equal(gate.reserve('dual'), 0);
  assert.equal(gate.reserve('dual'), 60000);
  now = 25000;
  assert.equal(gate.reserve('dual'), 35000);
  assert.equal(gate.reserve('independent'), 0);
  now = 60000;
  assert.equal(gate.reserve('dual'), 0);
  assert.equal(gate.remaining('independent'), 25000);
});

test('a native media failure or failed shared/warming operation fences background opens for both lenses', () => {
  let now = 1000;
  const recovery = backgroundConnectionRecovery({ now: () => now });
  const left = { group: 'dual', lens: '0' },
    right = { group: 'dual', lens: '1' };
  recovery.failed(left, 'cameraUnavailable', 'sharedLive');
  assert.equal(recovery.retryAt(right), 61000);
  now = 2000;
  recovery.failed(right, 'livePeerClosed');
  assert.equal(recovery.retryAt(left), 62000);
  recovery.failed(left, 'deviceAuthentication', 'catalog-warmup');
  assert.equal(recovery.retryAt(right), 122000);
  recovery.failed(right, 'liveReadTimeout');
  assert.equal(recovery.retryAt(left), 122000);
  assert.equal(recovery.retryAt({ group: 'other' }), 0);
  now = 122000;
  assert.equal(recovery.retryAt(left), 0);
  recovery.failed(left, 'cameraUnavailable', 'catalog-warmup');
  assert.equal(recovery.retryAt(right), 182000);
});

test('a go2rtc source repair reopens the requested blocked lenses of that physical camera', () => {
  const left = { features: { group: 'dual' }, engineAuthBlocked: true, wanted: true };
  const right = { ...left };
  const other = { ...left, features: { group: 'other' } };
  const stopped = { ...left, wanted: false };
  const opening = { ...left, mounting: true };
  const nativeBlocked = { ...left, engineAuthBlocked: false, authAddressBlocked: true };
  assert.deepEqual(repairedEnginePeers(left, [left, right, other, stopped, opening, nativeBlocked]), [left, right]);
});

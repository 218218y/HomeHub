import test from 'node:test';
import { savedDualView, savedLiveEngine, savedStreamPolicy } from '../public/layout-preference.js';
import assert from 'node:assert/strict';
import {
  engineRetryDelay,
  exclusiveLens,
  liveEngine,
  nativeRetryDelay,
  recoverNative,
  suspendLive,
} from '../public/live-policy.js';

const camera = { preference: 'go2rtc', control: false, supported: true, go2rtcAvailable: true };
test('a lost picture waits longer after every try, and never more than a minute or so', () => {
  const direct = [0, 1, 2, 3, 4, 9].map(retries => nativeRetryDelay('connectionClosed', retries));
  const floors = [750, 1500, 3000, 24000, 48000, 60000];
  direct.forEach((wait, n) => assert.ok(wait >= floors[n] && wait <= floors[n] + 1000, n + ': ' + wait));
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(engineRetryDelay), [750, 2000, 15000, 30000, 60000, 60000]);
});
test('enlargement does not request a new engine; only the explicit control or grid preference does', () => {
  assert.equal(liveEngine(camera).engine, 'go2rtc');
  assert.equal(liveEngine({ ...camera, control: true }).engine, 'xiaomi');
  assert.equal(liveEngine({ ...camera, preference: 'xiaomi' }).engine, 'xiaomi');
  assert.equal(liveEngine({ ...camera, preference: 'xiaomi', control: true }).engine, 'xiaomi');
});
test('Xiaomi keeps its engine intent and reports unavailable or unknown support', () => {
  const selected = { ...camera, preference: 'xiaomi' };
  assert.deepEqual(liveEngine({ ...selected, supported: false }), {
    engine: 'xiaomi',
    available: false,
    reason: 'unsupported',
  });
  assert.deepEqual(liveEngine({ ...selected, supported: undefined }), {
    engine: 'xiaomi',
    available: false,
    reason: 'inventory',
  });
  assert.deepEqual(liveEngine({ ...selected, go2rtcAvailable: false }), { engine: 'xiaomi', available: true });
  assert.deepEqual(liveEngine({ ...selected, useGroupGo2rtc: true }), {
    engine: 'go2rtc',
    available: true,
    reason: 'shared',
  });
  assert.equal(liveEngine({ ...selected, useGroupGo2rtc: true, control: true }).engine, 'xiaomi');
});
test('a cloud-only channel can display directly with either engine preference', () => {
  const source = { ...camera, go2rtcConfigured: false, go2rtcAvailable: false };
  for (const preference of ['xiaomi', 'go2rtc']) {
    assert.deepEqual(liveEngine({ ...source, preference }), { engine: 'xiaomi', available: true });
  }
  assert.deepEqual(liveEngine({ ...source, go2rtcConfigured: true }), { engine: 'go2rtc', available: false });
});

test('a partial go2rtc group keeps the configured channel and blocks the other until an explicit switch', () => {
  const configured = { ...camera, go2rtcConfigured: true, groupGo2rtcConfigured: true };
  const cloud = { ...configured, go2rtcConfigured: false, go2rtcAvailable: false };
  assert.deepEqual(liveEngine(configured), { engine: 'go2rtc', available: true });
  assert.deepEqual(liveEngine({ ...configured, go2rtcAvailable: false }), { engine: 'go2rtc', available: false });
  assert.deepEqual(liveEngine(cloud), { engine: 'go2rtc', available: false, reason: 'groupGo2rtc' });
  assert.deepEqual(liveEngine({ ...cloud, control: true }), { engine: 'xiaomi', available: true });
  assert.deepEqual(liveEngine({ ...cloud, groupGo2rtcConfigured: false }), { engine: 'xiaomi', available: true });
  assert.deepEqual(liveEngine({ ...cloud, groupGo2rtcConfigured: null }), {
    engine: 'go2rtc',
    available: false,
    reason: 'groupGo2rtc',
  });
});

test('exclusive viewing keeps one wanted lens and honors an explicit switch and focus', () => {
  const motor = { id: 'motor', wanted: true, player: {} };
  const fixed = { id: 'fixed', wanted: true };
  assert.equal(exclusiveLens([motor, fixed]), motor);
  assert.equal(exclusiveLens([motor, fixed], 'fixed'), fixed);
  assert.equal(exclusiveLens([motor, fixed], 'fixed', 'motor'), motor);
  const paused = { ...fixed, wanted: false };
  assert.equal(exclusiveLens([motor, paused], 'fixed'), paused);
});

test('shared Xiaomi is the default and saved single-lens viewing remains selected', () => {
  assert.equal(savedDualView(null), true);
  assert.equal(savedDualView({ columns: '2' }), true);
  assert.equal(savedDualView({ dualView: true }), true);
  assert.equal(savedDualView({ dualView: false }), false);
});
test('legacy engine preferences migrate once and a new explicit choice survives', () => {
  for (const layout of [
    null,
    {},
    { engine: 'go2rtc' },
    { engine: 'go2rtc', enginePreferenceVersion: 0 },
    { engine: 'xiaomi' },
    { engine: 'invalid', enginePreferenceVersion: 1 },
  ])
    assert.equal(savedLiveEngine(layout), 'xiaomi');
  assert.equal(savedLiveEngine({ engine: 'go2rtc', enginePreferenceVersion: 1 }), 'go2rtc');
});

test('Xiaomi retries temporary failures in place and stops retrying busy or permanent failures', () => {
  for (const failure of [
    'connectionClosed',
    'mediaBuffer',
    'playbackStalled',
    'decodeError',
    'addressConflict',
    'livePeerClosed',
    'liveReadTimeout',
    'liveReadEOF',
    'liveReadFailed',
  ]) {
    for (const retries of [0, 1, 2]) assert.equal(recoverNative(failure, retries), 'retry');
    assert.equal(recoverNative(failure, 3), 'backoff');
  }
  for (const failure of ['cameraBusy', 'cameraInUse', 'archiveInUse']) {
    assert.equal(recoverNative(failure, 0), 'retry');
    assert.equal(recoverNative(failure, 1), 'backoff');
  }
  assert.equal(recoverNative('format', 0), 'blocked');
  assert.equal(recoverNative('profileSignIn', 0), 'blocked');
  assert.equal(recoverNative('deviceAuthentication', 0), 'blocked');
  assert.equal(recoverNative('deviceAuthResponse', 0), 'retry');
  assert.equal(recoverNative('deviceAuthResponse', 1), 'blocked');
});
test('balanced and keep preserve existing peers during enlargement and control focus', () => {
  for (const policy of ['balanced', 'keep', 'economy']) {
    assert.equal(suspendLive({ policy }), false);
    assert.equal(suspendLive({ policy, otherControl: true }), policy === 'economy');
    assert.equal(suspendLive({ policy, reviewing: true }), policy !== 'keep');
    assert.equal(suspendLive({ policy, background: true }), policy !== 'keep');
    assert.equal(suspendLive({ policy, conflictingDevice: true }), true);
    assert.equal(suspendLive({ policy, archived: true }), true);
    assert.equal(suspendLive({ policy, archived: true, archiveOwner: true }), false);
  }
});

test('keep is the default for new and legacy layouts but explicit newer choices persist', () => {
  for (const layout of [null, {}, { policy: 'balanced' }, { policy: 'invalid' }])
    assert.equal(savedStreamPolicy(layout), 'keep');
  for (const policy of ['keep', 'balanced', 'economy'])
    assert.equal(savedStreamPolicy({ policy, policyVersion: 1 }), policy);
  assert.equal(savedStreamPolicy({ policy: 'economy' }), 'economy');
});

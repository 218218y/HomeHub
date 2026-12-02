import test from 'node:test';
import assert from 'node:assert/strict';
import { liveEngine, recoverNative, savedStreamPolicy, suspendLive } from '../public/live-policy.js';

const camera = { preference: 'go2rtc', control: false, supported: true, failed: false, shared: false };
test('enlargement does not request a new engine; only the explicit control or grid preference does', () => {
  assert.equal(liveEngine(camera).engine, 'go2rtc');
  assert.equal(liveEngine({ ...camera, control: true }).engine, 'xiaomi');
  assert.equal(liveEngine({ ...camera, preference: 'xiaomi' }).engine, 'xiaomi');
  assert.equal(liveEngine({ ...camera, preference: 'xiaomi', control: true }).engine, 'xiaomi');
});
test('unsupported, failed, and shared physical cameras have explicit fallback reasons', () => {
  const selected = { ...camera, preference: 'xiaomi' };
  assert.deepEqual(liveEngine({ ...selected, supported: false }), { engine: 'go2rtc', reason: 'unsupported' });
  assert.deepEqual(liveEngine({ ...selected, failed: true }), { engine: 'go2rtc', reason: 'failed' });
  assert.deepEqual(liveEngine({ ...selected, shared: true }), { engine: 'go2rtc', reason: 'shared' });
  assert.equal(liveEngine({ ...selected, shared: true, control: true }).engine, 'xiaomi');
  assert.deepEqual(liveEngine({ ...camera, failed: true }), { engine: 'go2rtc' });
});
test('an authorization failure enables direct playback only for a supported exclusive camera', () => {
  const rejected = { ...camera, authorization: true };
  assert.deepEqual(liveEngine(rejected), { engine: 'xiaomi', reason: 'authorization' });
  for (const override of [{ shared: true }, { supported: false }, { failed: true }]) {
    assert.equal(liveEngine({ ...rejected, ...override }).engine, 'go2rtc');
  }
});

test('Xiaomi retries a transient failure once and avoids an engine loop or a competing busy stream', () => {
  for (const failure of ['connectionClosed', 'mediaBuffer', 'playbackStalled', 'decodeError']) {
    assert.equal(recoverNative(failure, 0, false), 'retry');
    assert.equal(recoverNative(failure, 1, false), 'fallback');
    assert.equal(recoverNative(failure, 1, true), 'blocked');
  }
  for (const failure of ['cameraBusy', 'cameraInUse', 'archiveInUse']) {
    assert.equal(recoverNative(failure, 0, false), 'retry');
    assert.equal(recoverNative(failure, 1, false), 'blocked');
  }
  assert.equal(recoverNative('format', 0, false), 'fallback');
  assert.equal(recoverNative('profileSignIn', 0, true), 'blocked');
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
  for (const layout of [null, {}, { policy: 'balanced' }, { policy: 'invalid' }]) assert.equal(savedStreamPolicy(layout), 'keep');
  for (const policy of ['keep', 'balanced', 'economy']) assert.equal(savedStreamPolicy({ policy, policyVersion: 1 }), policy);
  assert.equal(savedStreamPolicy({ policy: 'economy' }), 'economy');
});

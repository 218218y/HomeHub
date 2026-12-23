import assert from 'node:assert/strict';
import test from 'node:test';
import { startLiveSession } from '../public/live-session.js';

function fixture() {
  const callbacks = new Map();
  let key = 0;
  const video = Object.assign(new EventTarget(), {
    requestVideoFrameCallback(ready) {
      callbacks.set(++key, ready);
      return key;
    },
    cancelVideoFrameCallback(id) {
      callbacks.delete(id);
    },
  });
  const calls = [];
  const player = { video, ondisconnect: () => calls.push('disconnect'), remove: () => calls.push('remove') };
  return { video, callbacks, calls, player };
}

test('one live session owns the video callbacks, deadline and transport cleanup', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { video, callbacks, calls, player } = fixture();
  const session = startLiveSession({
    open: () => player,
    visible: () => true,
    playing: () => {
      calls.push('frame');
      session.setDeadline();
    },
    stalled: () => {},
    autoMuted: () => calls.push('muted'),
    blocked: () => {
      calls.push('blocked');
      session.setDeadline();
    },
    failed: reason => calls.push(reason),
  });
  try {
    session.setDeadline(20, 'initialFrameTimeout');
    t.mock.timers.tick(10);
    session.setDeadline(20, 'initialFrameTimeout');
    video.dispatchEvent(new Event('homehub-play-blocked'));
    t.mock.timers.tick(20);
    assert.deepEqual(calls, ['blocked']);
    session.setDeadline(20, 'initialFrameTimeout');
    callbacks.get(1)(0, { mediaTime: 1 });
    assert.equal(session.player, player);
    t.mock.timers.tick(30);
    assert.deepEqual(calls, ['blocked', 'frame']);
    const late = callbacks.get(2);
    session.dispose();
    session.dispose();
    late(0, { mediaTime: 2 });
    video.dispatchEvent(new Event('homehub-auto-muted'));
    assert.equal(session.signal.aborted, true);
    assert.deepEqual(calls, ['blocked', 'frame', 'disconnect', 'remove']);
  } finally {
    session.dispose();
  }
});

test('an opening failure is published once after the caller can bind the session', async () => {
  const { video, callbacks, calls, player } = fixture();
  let handle;
  const session = startLiveSession({
    open(_visible, fail) {
      fail('format');
      fail('repeat');
      return player;
    },
    visible: () => true,
    playing: () => calls.push('frame'),
    stalled: () => {},
    resized: () => calls.push('resize'),
    failed(reason) {
      assert.ok(handle);
      calls.push(reason);
    },
  });
  handle = session;
  try {
    callbacks.get(1)(0, { mediaTime: 1 });
    video.dispatchEvent(new Event('resize'));
    assert.deepEqual(calls, []);
    await Promise.resolve();
    assert.deepEqual(calls, ['format']);
  } finally {
    session.dispose();
  }
});

test('repeated reconciliation preserves a playback deadline and suspension invalidates it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, player } = fixture();
  let presented = false;
  const session = startLiveSession({
    open: () => player,
    visible: () => true,
    frameVisible: () => presented,
    playing: () => {},
    stalled: () => {},
    failed: reason => calls.push(reason),
  });
  try {
    session.setDeadline(20, 'initialFrameTimeout');
    t.mock.timers.tick(20);
    assert.deepEqual(calls, []);
    presented = true;
    session.setDeadline(20, 'playbackStalled');
    t.mock.timers.tick(10);
    session.setDeadline(20, 'playbackStalled');
    t.mock.timers.tick(10);
    assert.deepEqual(calls, ['playbackStalled']);
    session.setDeadline(20, 'repeated');
    t.mock.timers.tick(20);
    assert.deepEqual(calls, ['playbackStalled']);
  } finally {
    session.dispose();
  }
});

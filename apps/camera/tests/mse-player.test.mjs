import assert from 'node:assert/strict';
import test from 'node:test';
import { createMsePlayer, observeLiveFrames } from '../public/mse-player.js';

function fixture(t) {
  const video = Object.assign(new EventTarget(), {
    paused: true, currentTime: 6, buffered: { length: 1, start: () => 0, end: () => 8 },
    play: async () => {}, pause() {}, load() {}, remove() {}, removeAttribute() {},
  });
  const ops = [];
  let quota = 0;
  const buffer = Object.assign(new EventTarget(), {
    updating: false,
    appendBuffer(value) {
      assert.equal(this.updating, false);
      if (quota > 0) { quota--; throw new DOMException('Full', 'QuotaExceededError'); }
      ops.push({ append: [...new Uint8Array(value)] });
      this.updating = true;
    },
    remove(start, end) { assert.equal(this.updating, false); ops.push({ remove: [start, end] }); this.updating = true; },
    done() { this.updating = false; this.dispatchEvent(new Event('updateend')); },
  });
  let media, socket;
  class Source extends EventTarget {
    constructor() { super(); media = this; this.readyState = 'open'; }
    addSourceBuffer() { return buffer; }
    static isTypeSupported() { return true; }
  }
  class Socket extends EventTarget {
    static OPEN = 1;
    constructor() { super(); socket = this; this.readyState = 1; }
    send() {}
    close() { this.closed = (this.closed || 0) + 1; this.dispatchEvent(new Event('close')); }
    frame(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
  }
  const saved = new Map();
  for (const [key, value] of Object.entries({ document: { createElement: () => video }, window: { ManagedMediaSource: Source },
    location: new URL('http://127.0.0.1/'), WebSocket: Socket })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.after(() => {
    for (const [key, previous] of saved) {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const failures = [];
  const player = createMsePlayer(Source, { append() {} }, '/stream', () => true, reason => failures.push(reason));
  media.dispatchEvent(new Event('sourceopen'));
  socket.frame(JSON.stringify({ type: 'mse', value: 'video/mp4' }));
  return { player, video, buffer, socket, ops, failures, quota: value => { quota = value; } };
}

test('the live buffer keeps media in order and retries mixed chunks only after eviction completes', t => {
  const { player, buffer, socket, ops, failures, quota } = fixture(t);
  socket.frame(Uint8Array.of(1).buffer);
  socket.frame(Uint8Array.of(2).buffer);
  socket.frame(Uint8Array.of(3, 4).buffer);
  assert.deepEqual(ops, [{ append: [1] }]);
  quota(1);
  buffer.done();
  assert.deepEqual(ops, [{ append: [1] }, { remove: [0, 5] }]);
  socket.frame(Uint8Array.of(5).buffer);
  buffer.done();
  assert.deepEqual(ops, [{ append: [1] }, { remove: [0, 5] }, { append: [2, 3, 4] }]);
  buffer.done();
  assert.deepEqual(ops[3], { append: [5] });
  player.ondisconnect();
  player.ondisconnect();
  buffer.done();
  socket.frame(Uint8Array.of(6).buffer);
  player.resume();
  assert.equal(ops.length, 4);
  assert.equal(socket.closed, 1);
  assert.deepEqual(failures, []);
});

test('unrecoverable quota closes the connection without retrying before a useful eviction', t => {
  const { video, buffer, socket, ops, failures, quota } = fixture(t);
  video.buffered = { length: 1, start: () => 6, end: () => 8 };
  quota(1);
  socket.frame(Uint8Array.of(1).buffer);
  buffer.done();
  assert.deepEqual(ops, []);
  assert.deepEqual(failures, ['mediaBuffer']);
  assert.equal(socket.closed, 1);
});

test('overflow closes the connection without appending later media to the old buffer', t => {
  const { buffer, socket, ops, failures } = fixture(t);
  socket.frame(Uint8Array.of(1).buffer);
  socket.frame(new ArrayBuffer((8 << 20) + 1));
  buffer.done();
  socket.frame(Uint8Array.of(2).buffer);
  assert.deepEqual(ops, [{ append: [1] }]);
  assert.deepEqual(failures, ['mediaBuffer']);
  assert.equal(socket.closed, 1);
});

test('real frame callbacks establish playback and callbacks after disposal are ignored', () => {
  let current, cancelled, presented = 0;
  const video = {
    requestVideoFrameCallback(callback) { current = callback; return 41; },
    cancelVideoFrameCallback(id) { cancelled = id; },
  };
  const stop = observeLiveFrames(video, () => true, () => presented++, () => assert.fail('unexpected stall'));
  try {
    assert.equal(presented, 0);
    current(100, { mediaTime: 3 });
    current(101, { mediaTime: 3 });
    current(102, { mediaTime: 4 });
    assert.equal(presented, 1);
  } finally { stop(); }
  assert.equal(cancelled, 41);
  current(103, { mediaTime: 5 });
  assert.equal(presented, 1);
});

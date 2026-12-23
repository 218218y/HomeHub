import assert from 'node:assert/strict';
import test from 'node:test';
import { createMsePlayer, observeLiveFrames } from '../public/mse-player.js';

function fixture(t, { visible = () => true, userAgent = 'Chromium', direct = false } = {}) {
  const video = Object.assign(new EventTarget(), {
    paused: true,
    currentTime: 6,
    buffered: { length: 1, start: () => 0, end: () => 8 },
    play: async () => {},
    pause() {},
    load() {},
    remove() {},
    removeAttribute() {},
  });
  const ops = [];
  const sent = [];
  let quota = 0;
  const buffer = Object.assign(new EventTarget(), {
    updating: false,
    appendBuffer(value) {
      assert.equal(this.updating, false);
      if (quota > 0) {
        quota--;
        throw new DOMException('Full', 'QuotaExceededError');
      }
      ops.push({ append: [...new Uint8Array(value)] });
      this.updating = true;
    },
    remove(start, end) {
      assert.equal(this.updating, false);
      ops.push({ remove: [start, end] });
      this.updating = true;
    },
    done() {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    },
  });
  let media, socket;
  /* eslint-disable @typescript-eslint/no-this-alias -- The test drives the newest instance from outside. */
  class Source extends EventTarget {
    constructor() {
      super();
      media = this;
      this.readyState = 'open';
    }
    addSourceBuffer() {
      return buffer;
    }
    setLiveSeekableRange(start, end) {
      this.range = [start, end];
    }
    static isTypeSupported() {
      return true;
    }
  }
  class Socket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      socket = this;
      this.readyState = 1;
    }
    send(value) {
      sent.push(value);
    }
    close() {
      this.closed = (this.closed || 0) + 1;
      this.dispatchEvent(new Event('close'));
    }
    frame(data) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  /* eslint-enable @typescript-eslint/no-this-alias */
  const saved = new Map();
  for (const [key, value] of Object.entries({
    document: { createElement: () => video },
    window: { ManagedMediaSource: Source, navigator: { userAgent } },
    location: new URL('http://127.0.0.1/'),
    WebSocket: Socket,
  })) {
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
  const player = createMsePlayer(Source, { append() {} }, '/stream', visible, reason => failures.push(reason), direct);
  media.dispatchEvent(new Event('sourceopen'));
  socket.frame(JSON.stringify({ type: 'mse', value: 'video/mp4' }));
  return {
    player,
    video,
    buffer,
    socket,
    media,
    ops,
    failures,
    sent,
    quota: value => {
      quota = value;
    },
  };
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
  let current,
    cancelled,
    presented = 0;
  const video = {
    requestVideoFrameCallback(callback) {
      current = callback;
      return 41;
    },
    cancelVideoFrameCallback(id) {
      cancelled = id;
    },
  };
  const observer = observeLiveFrames(
    video,
    () => true,
    () => presented++,
    () => assert.fail('unexpected stall'),
  );
  try {
    assert.equal(presented, 0);
    current(100, { mediaTime: 3 });
    current(101, { mediaTime: 3 });
    current(102, { mediaTime: 4 });
    assert.equal(presented, 1);
    observer.verify();
    current(103, { mediaTime: 4 });
    assert.equal(presented, 1);
    current(104, { mediaTime: 5 });
    assert.equal(presented, 2);
  } finally {
    observer.stop();
  }
  assert.equal(cancelled, 41);
  current(105, { mediaTime: 6 });
  assert.equal(presented, 2);
});

test('moderate go2rtc drift is corrected by playback rate, not a seek or a new connection', t => {
  let visible = true;
  const { player, video, buffer, socket, media, failures } = fixture(t, { visible: () => visible });
  video.paused = false;
  video.currentTime = 5.5;
  socket.frame(Uint8Array.of(1).buffer);
  assert.equal(video.currentTime, 5.5);
  assert.equal(video.playbackRate, 1.1);
  assert.deepEqual(media.range, [0, 8]);
  visible = false;
  buffer.done();
  assert.equal(video.playbackRate, 1);
  video.currentTime = 1;
  visible = true;
  player.resume();
  assert.equal(video.currentTime, 7.35);
  assert.equal(video.playbackRate, 1);
  assert.deepEqual(failures, []);
  assert.equal(socket.closed, undefined);
  player.ondisconnect();
});

test('a gap is recovered near the live edge without repeatedly seeking at the buffered end', t => {
  const { player, video, buffer, socket } = fixture(t);
  video.paused = false;
  video.buffered = { length: 2, start: i => [0, 5][i], end: i => [2, 8][i] };
  video.currentTime = 3;
  socket.frame(Uint8Array.of(1).buffer);
  assert.equal(video.currentTime, 7.35);
  video.currentTime = 8;
  buffer.done();
  player.resume();
  assert.equal(video.currentTime, 8);
  player.ondisconnect();
});

test('WebKit avoids playback-rate changes', t => {
  const { player, video, socket } = fixture(t, { userAgent: 'AppleWebKit Safari' });
  video.paused = false;
  video.playbackRate = 1;
  video.currentTime = 5.5;
  socket.frame(Uint8Array.of(1).buffer);
  assert.equal(video.currentTime, 5.5);
  assert.equal(video.playbackRate, 1);
  player.ondisconnect();
});

test('direct Xiaomi receives format and binary media on a socket without an HTTP stream or go2rtc negotiation', t => {
  const { player, socket, media, ops, sent, failures } = fixture(t, { direct: true });
  socket.dispatchEvent(new Event('open'));
  socket.frame(Uint8Array.of(4, 5, 6).buffer);
  assert.deepEqual(ops, [{ append: [4, 5, 6] }]);
  assert.deepEqual(sent, []);
  assert.ok(player.metrics.connectionMs >= 0);
  assert.ok(player.metrics.firstMediaMs >= 0);
  assert.equal(player.metrics.peakPendingBytes, 3);
  assert.equal(player.metrics.mimeType, null);
  media.dispatchEvent(new Event('sourceopen'));
  player.ondisconnect();
  assert.equal(socket.closed, 1);
  assert.deepEqual(failures, []);
});

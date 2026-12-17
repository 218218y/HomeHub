import assert from 'node:assert/strict';
import test from 'node:test';
import { bindLiveTalk, speechQueue, createTalkCoordinator, playerAudioState } from '../public/live-talk.js';

test('a 180 ms reply preserves captured speech and bounds the in-flight work', async () => {
  let at = 0;
  let reply;
  const sent = [];
  const queue = speechQueue(batch => {
    assert.equal(reply, undefined);
    assert.ok(batch.length <= 12);
    sent.push(...batch);
    return new Promise(resolve => { reply = { at: at + 180, resolve }; });
  }, assert.fail, () => at);
  async function advance(to) {
    while (reply && reply.at <= to) {
      const current = reply;
      reply = undefined;
      at = current.at;
      current.resolve({ dropped: 0 });
      await Promise.resolve();
    }
    at = to;
  }
  for (let index = 0; index < 100; index++) {
    await advance(index * 20);
    queue.push(index);
  }
  await advance(2600);
  assert.ok(sent.length >= 97);
  assert.deepEqual(sent, Array.from({ length: sent.length }, (_, i) => i));
  assert.equal(queue.stats().browserDropped, 0);
  assert.equal(queue.stats().acknowledged, sent.length);
  assert.ok(queue.stats().peakQueueMs < 240);
});

test('slow transport drops bounded stale backlog, and closing never replays it', async () => {
  let at = 0;
  const replies = [];
  const sent = [];
  const queue = speechQueue(batch => {
    sent.push(batch);
    return new Promise(resolve => replies.push(resolve));
  }, assert.fail, () => at);
  for (let index = 0; index < 28; index++) {
    at = index * 20;
    queue.push(index);
  }
  assert.equal(sent.length, 1);
  replies[0]({ dropped: 0 });
  await Promise.resolve();
  assert.deepEqual(sent[1], Array.from({ length: 12 }, (_, i) => i + 16));
  assert.equal(queue.stats().browserDropped, 12);
  queue.close();
  replies[1]({ dropped: 2 });
  await Promise.resolve();
  queue.push(28);
  assert.equal(sent.length, 2);
  assert.equal(queue.stats().workerDropped, 2);
});

function fixture(t, capture, respond = () => Response.json({ accepted: true }), options = {}) {
  const button = new EventTarget();
  const attributes = new Map();
  button.setAttribute = (key, value) => attributes.set(key, value);
  button.removeAttribute = key => attributes.delete(key);
  const buffer = new EventTarget();
  const credits = [];
  buffer.postMessage = value => credits.push(value);
  const audio = { time: 0, encoded: [], closed: 0 };
  const status = {};
  const requests = [];
  const paths = [];
  const modules = [];
  const listening = [];
  const microphone = { requests: 0, stopped: 0 };
  const track = Object.assign(new EventTarget(), { stop: () => microphone.stopped++ });
  const globals = {
    window: Object.assign(new EventTarget(), { isSecureContext: true, AudioContext: {}, AudioWorkletNode: {}, AudioData: {}, AudioEncoder: {} }),
    document: Object.assign(new EventTarget(), { hidden: false, hasFocus: () => options.focused !== false }),
    navigator: { mediaDevices: { getUserMedia() {
      microphone.requests++;
      return capture ? capture.then(() => ({ getTracks: () => [track] })) : Promise.resolve({ getTracks: () => [track] });
    } } },
    AudioContext: class {
      constructor({ sampleRate }) { this.sampleRate = sampleRate; }
      get currentTime() { return audio.time; }
      audioWorklet = { addModule: async path => { modules.push(path); } };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    },
    AudioWorkletNode: class extends EventTarget { port = buffer; disconnect() { if (options.disconnectError) throw new Error('disposed'); } constructor() { super(); audio.node = this; } },
    AudioData: class { constructor(input) { Object.assign(this, input); } close() { audio.closed++; } },
    AudioEncoder: class {
      state = 'configured';
      encodeQueueSize = 0;
      constructor(callbacks) { audio.encoder = this; this.callbacks = callbacks; }
      encode(frame) { audio.encoded.push(frame.timestamp); }
      static async isConfigSupported() { return { supported: true }; }
      configure(config) { audio.config = config; }
      close() { this.state = 'closed'; }
    },
    fetch: async (url, input) => {
      paths.push(url);
      const request = JSON.parse(input.body);
      requests.push(request);
      return respond(request);
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  const camera = { id: 'a'.repeat(24), owner: crypto.randomUUID(), buttons: { talk: button }, player: {}, features: options.features };
  const reconnects = [];
  const call = bindLiveTalk(camera, status, value => listening.push(value), () => reconnects.push(camera.player), () => true,
    options.coordinator, options.lab, options.mount, { prepare: options.prepare });
  return { call, button, attributes, requests, listening, microphone, camera, reconnects, status, buffer, credits, audio, paths, modules };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('the dual trial captures and submits two 40 ms wideband blocks per batch', async t => {
  let needsFocus = true;
  const f = fixture(t, null, undefined, { features: { talkWideband: true }, prepare() {
    const switching = needsFocus;
    needsFocus = false;
    return switching;
  } });
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.microphone.requests, 0);
  assert.deepEqual(f.requests, []);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.audio.config.sampleRate, 16000);
  assert.equal(f.audio.config.opus.application, 'voip');
  assert.equal(f.audio.config.opus.frameDuration, 40000);
  for (let i = 0; i < 2; i++) {
    f.buffer.onmessage({ data: { samples: new Float32Array(640), sequence: i, startFrame: i * 640 } });
    f.audio.encoder.callbacks.output({ byteLength: 2, timestamp: i * 40000, duration: 40000, copyTo: bytes => bytes.set([0x50, 1]) });
  }
  await settle();
  assert.deepEqual(f.audio.encoded, [0, 40000]);
  assert.equal(f.requests[1].packets.length, 2);
  f.button.dispatchEvent(new Event('click'));
  await settle();
});

test('HLC7 captures and sends 40 ms G.711 A-law without WebCodecs', async t => {
  const f = fixture(t, null, undefined, { features: { talkPCMA: true } });
  delete window.AudioEncoder;
  delete window.AudioData;
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.requests[0].codec, 'pcma');
  assert.equal(f.requests[0].probe, undefined);
  assert.equal(f.audio.encoder, undefined);
  const samples = new Float32Array(320);
  samples.set([0, -1 / 32768, 1 / 128, -1 / 128, 0.5, -0.5, 1, -1]);
  f.audio.time = 0.08;
  for (let sequence = 0; sequence < 2; sequence++) {
    f.buffer.onmessage({ data: { samples, sequence, startFrame: sequence * 320 } });
  }
  await settle();
  const packets = f.requests[1].packets.map(packet => Buffer.from(packet, 'base64'));
  assert.equal(packets.length, 2);
  assert.equal(packets[0].length, 320);
  assert.deepEqual([...packets[0].subarray(0, 8)], [0xd5, 0x55, 0xc5, 0x5a, 0xa5, 0x3a, 0xaa, 0x2a]);
  assert.deepEqual(packets[0], packets[1]);
  assert.deepEqual(f.credits, [{ ack: 0 }, { ack: 1 }]);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(f.requests.map(request => request.action), ['start', 'frames', 'stop']);
  assert.equal(f.microphone.stopped, 1);
});

test('lost stop reply retries the same lease before a second capture', async t => {
  let lost = true;
  const f = fixture(t, null, ({ action }) => {
    if (action === 'stop' && lost) { lost = false; throw new Error('lost reply'); }
    return Response.json({ accepted: true });
  });
  const click = async () => { f.button.dispatchEvent(new Event('click')); await settle(); };
  await click();
  await click();
  assert.equal(f.attributes.get('aria-label'), 'נסה שוב לסגור את הדיבור');
  await click();
  assert.equal(f.microphone.requests, 1);
  assert.deepEqual(f.requests[1], f.requests[2]);
  await click();
  assert.equal(f.microphone.requests, 2);
  assert.notEqual(f.requests[3].lease, f.requests[0].lease);
  await click();
});

test('an unavailable speaker requires a fresh live player before another capture', async t => {
  const f = fixture(t, null, ({ action }) => action === 'stop'
    ? Response.json({ error: 'cameraUnavailable' }, { status: 502 }) : Response.json({ accepted: true }));
  const click = async () => { f.button.dispatchEvent(new Event('click')); await settle(); };
  await click();
  await click();
  await click();
  assert.equal(f.reconnects.length, 1);
  assert.equal(f.microphone.requests, 1);
  f.call.playing(f.camera.player);
  await click();
  assert.equal(f.microphone.requests, 1);
  f.camera.player = {};
  f.call.playing(f.camera.player);
  await click();
  assert.equal(f.microphone.requests, 2);
  await click();
});

test('one click opens both audio directions, release leaves them open, and the next click closes them', async t => {
  const { button, attributes, requests, listening, microphone, paths, modules } = fixture(t, null, undefined, { mount: '/apps/camera' });
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(paths, ['/apps/camera/api/devices/' + 'a'.repeat(24) + '/talk']);
  assert.deepEqual(modules, ['/apps/camera/assets/talk-capture.js']);
  assert.deepEqual(requests.map(request => request.action), ['start']);
  assert.deepEqual(listening, [true]);
  assert.equal(attributes.get('aria-pressed'), 'true');
  assert.equal(microphone.requests, 1);
  assert.equal(microphone.stopped, 0);

  button.dispatchEvent(new Event('pointerup'));
  button.dispatchEvent(new Event('keyup'));
  button.dispatchEvent(new Event('blur'));
  assert.equal(microphone.stopped, 0);

  button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(requests.map(request => request.action), ['start', 'stop']);
  assert.deepEqual(listening, [true, false]);
  assert.equal(requests[0].generation, requests[1].generation);
  assert.equal(requests[0].lease, requests[1].lease);
  assert.equal(microphone.stopped, 1);
  assert.equal(attributes.get('aria-pressed'), 'false');
});

test('a second click while permission is pending closes a late microphone without opening the speaker', async t => {
  let grant;
  const { button, requests, listening, microphone } = fixture(t, new Promise(resolve => { grant = resolve; }));
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(microphone.requests, 1);
  button.dispatchEvent(new Event('click'));
  grant();
  await settle();
  assert.equal(microphone.stopped, 1);
  assert.deepEqual(requests, []);
  assert.deepEqual(listening, [true, false]);
});

test('leaving the document stops the microphone and requests speaker closure', async t => {
  const { button, requests, listening, microphone } = fixture(t);
  button.dispatchEvent(new Event('click'));
  await settle();
  window.dispatchEvent(new Event('pagehide'));
  await settle();
  assert.deepEqual(requests.map(request => request.action), ['start', 'stop']);
  assert.deepEqual(listening, [true, false]);
  assert.equal(microphone.stopped, 1);
});


test('switching to another window or tab does not close an open conversation', async t => {
  const { button, requests, listening, microphone, call } = fixture(t);
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(call.active(), true);
  window.dispatchEvent(new Event('blur'));
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.deepEqual(requests.map(request => request.action), ['start']);
  assert.deepEqual(listening, [true]);
  assert.equal(microphone.stopped, 0);
  assert.equal(call.active(), true);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(microphone.stopped, 0);
  // Closing the page or losing the network still ends it.
  window.dispatchEvent(new Event('offline'));
  await settle();
  assert.deepEqual(requests.map(request => request.action), ['start', 'stop']);
  assert.equal(microphone.stopped, 1);
  assert.equal(call.active(), false);
});

test('a conversation opened after a permission prompt stays open although the page is not focused', async t => {
  const { button, requests, listening, microphone } = fixture(t, undefined, undefined, { focused: false });
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(requests.map(request => request.action), ['start']);
  assert.deepEqual(listening, [true]);
  assert.equal(microphone.stopped, 0);
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(microphone.stopped, 1);
});

test('a tab reserves the microphone before permission and releases on cancellation', async t => {
  const coordinator = createTalkCoordinator();
  let grant;
  const f = fixture(t, new Promise(resolve => { grant = resolve; }), undefined, { coordinator });
  const other = {};
  f.button.dispatchEvent(new Event('click'));
  assert.equal(coordinator.acquire(other), false);
  assert.deepEqual(f.listening, [true]);
  await settle();
  f.button.dispatchEvent(new Event('click'));
  assert.equal(coordinator.acquire(other), true);
  grant();
  await settle();
  assert.equal(f.microphone.stopped, 1);
  assert.deepEqual(f.requests, []);
});

test('failed stop keeps ownership until transport is detached, without stranding other tiles', async t => {
  const coordinator = createTalkCoordinator();
  const f = fixture(t, null, ({ action }) => action === 'stop' ? Promise.reject(new Error('lost')) : Response.json({ accepted: true }), { coordinator });
  f.button.dispatchEvent(new Event('click')); await settle();
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(coordinator.acquire({}), false);
  f.call.playerClosed(f.camera.player);
  assert.equal(coordinator.acquire({}), true);
});

test('lab opt-in goes only on start and audio capture never enters ordinary metrics', async t => {
  const probe = { version: 1, rx: [{ data: 'private' }], tx: [] };
  const captures = [];
  const f = fixture(t, null, ({ action }) => action === 'stop' ? Response.json({ accepted: true, probe, metrics: { written: 2 } }) : Response.json({ accepted: true }),
    { lab: { consume: () => 40, received: value => captures.push(value) } });
  f.button.dispatchEvent(new Event('click')); await settle();
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(f.requests[0].probe, true);
  assert.equal(f.requests[0].frameMs, 40);
  assert.equal(f.requests[1].probe, undefined);
  assert.deepEqual(captures, [probe]);
  assert.equal(f.call.metrics().worker.written, 2);
  assert.ok(!JSON.stringify(f.call.metrics()).includes('private'));
});

test('disposed media cannot prevent stop cleanup', () => {
  assert.equal(playerAudioState({ video: { get buffered() { throw new Error('disposed'); } } }), undefined);
});

test('the visible open status agrees with the browser contract', async t => {
  const f = fixture(t);
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(f.status.textContent, 'השיחה פתוחה');
  assert.equal(f.status.hidden, false);
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(f.status.hidden, true);
});

test('HTTP success without an accepted receipt cannot open or release a speaker', async t => {
  let stops = 0;
  const coordinator = createTalkCoordinator();
  const f = fixture(t, null, ({ action }) => action === 'start' || ++stops === 1
    ? Response.json({}) : Response.json({ accepted: true }), { coordinator });
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.deepEqual(f.requests.map(item => item.action), ['start', 'stop']);
  assert.equal(f.microphone.stopped, 1);
  assert.equal(f.attributes.get('aria-label'), 'נסה שוב לסגור את הדיבור');
  assert.equal(coordinator.acquire({}), false);
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.deepEqual(f.requests[1], f.requests[2]);
  assert.equal(coordinator.acquire({}), true);
});

test('a disposed capture node cannot prevent microphone or speaker cleanup', async t => {
  const f = fixture(t, null, undefined, { disconnectError: true });
  f.button.dispatchEvent(new Event('click')); await settle();
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(f.microphone.stopped, 1);
  assert.deepEqual(f.requests.map(item => item.action), ['start', 'stop']);
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
});

test('an export failure does not cause a second stop or retain ownership', async t => {
  const coordinator = createTalkCoordinator();
  const f = fixture(t, null, ({ action }) => Response.json({ accepted: true, ...(action === 'stop' && { probe: {} }) }),
    { coordinator, lab: { consume: () => 20, received() { throw new Error('UI unavailable'); } } });
  f.button.dispatchEvent(new Event('click')); await settle();
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
  assert.equal(coordinator.acquire({}), true);
  assert.deepEqual(f.requests.map(item => item.action), ['start', 'stop']);
});

test('speech that aged upstream is discarded instead of being marked fresh by the HTTP queue', async () => {
  const sent = [];
  const queue = speechQueue(async batch => { sent.push(batch); return { accepted: true }; }, assert.fail, () => 1000);
  queue.push('old', 241);
  for (let i = 0; i < 4; i++) queue.push(i, 20);
  await settle();
  assert.deepEqual(sent, [[0, 1, 2, 3]]);
  assert.equal(queue.stats().browserDropped, 1);
  assert.equal(queue.stats().peakQueueMs, 20);
});

test('capture delivers credits, preserves timestamps and discards stale or backlogged microphone blocks', async t => {
  const f = fixture(t);
  f.button.dispatchEvent(new Event('click')); await settle();
  f.audio.time = 1;
  const block = (sequence, startFrame) => f.buffer.onmessage({ data: { sequence, startFrame, samples: new Float32Array(960) } });
  block(0, 0); // microphone samples from almost a second ago
  block(3, 46080); // two missing worklet blocks, then a fresh one
  assert.deepEqual(f.credits, [{ ack: 0 }, { ack: 3 }]);
  assert.deepEqual(f.audio.encoded, [960000]);
  assert.equal(f.audio.closed, 1);
  assert.equal(f.call.metrics().captureDropped, 3);
  assert.equal(f.call.metrics().peakCaptureMs, 980);
  f.audio.encoder.encodeQueueSize = 4;
  block(4, 47040);
  assert.equal(f.call.metrics().encoderDropped, 1);
  assert.deepEqual(f.audio.encoded, [960000]);
  f.button.dispatchEvent(new Event('click')); await settle();
});

test('a fatal AudioWorklet processor error closes the microphone and requests speaker stop immediately', async t => {
  const f = fixture(t);
  f.button.dispatchEvent(new Event('click')); await settle();
  f.audio.node.dispatchEvent(new Event('processorerror'));
  await settle();
  assert.deepEqual(f.requests.map(item => item.action), ['start', 'stop']);
  assert.equal(f.microphone.stopped, 1);
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
});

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

function fixture(t, capture, respond = () => new Response(null, { status: 200 }), options = {}) {
  const button = new EventTarget();
  const attributes = new Map();
  button.setAttribute = (key, value) => attributes.set(key, value);
  button.removeAttribute = key => attributes.delete(key);
  const buffer = new EventTarget();
  const status = {};
  const requests = [];
  const listening = [];
  const microphone = { requests: 0, stopped: 0 };
  const track = Object.assign(new EventTarget(), { stop: () => microphone.stopped++ });
  const globals = {
    window: Object.assign(new EventTarget(), { isSecureContext: true, AudioContext: {}, AudioWorkletNode: {}, AudioData: {}, AudioEncoder: {} }),
    document: Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }),
    navigator: { mediaDevices: { getUserMedia() {
      microphone.requests++;
      return capture ? capture.then(() => ({ getTracks: () => [track] })) : Promise.resolve({ getTracks: () => [track] });
    } } },
    AudioContext: class {
      audioWorklet = { addModule: async () => {} };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    },
    AudioWorkletNode: class { port = buffer; disconnect() {} },
    AudioEncoder: class {
      state = 'configured';
      static async isConfigSupported() { return { supported: true }; }
      configure() {}
      close() { this.state = 'closed'; }
    },
    fetch: async (_url, input) => {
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
  const camera = { id: 'a'.repeat(24), owner: crypto.randomUUID(), buttons: { talk: button }, player: {} };
  const reconnects = [];
  const call = bindLiveTalk(camera, status, value => listening.push(value), () => reconnects.push(camera.player), () => true, options.coordinator, options.lab);
  return { call, button, attributes, requests, listening, microphone, camera, reconnects };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('lost stop reply retries the same lease before a second capture', async t => {
  let lost = true;
  const f = fixture(t, null, ({ action }) => {
    if (action === 'stop' && lost) { lost = false; throw new Error('lost reply'); }
    return new Response();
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
    ? Response.json({ error: 'cameraUnavailable' }, { status: 502 }) : new Response());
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
  const { button, attributes, requests, listening, microphone } = fixture(t);
  button.dispatchEvent(new Event('click'));
  await settle();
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
  const f = fixture(t, null, ({ action }) => action === 'stop' ? Promise.reject(new Error('lost')) : new Response(), { coordinator });
  f.button.dispatchEvent(new Event('click')); await settle();
  f.button.dispatchEvent(new Event('click')); await settle();
  assert.equal(coordinator.acquire({}), false);
  f.call.playerClosed(f.camera.player);
  assert.equal(coordinator.acquire({}), true);
});

test('lab opt-in goes only on start and audio capture never enters ordinary metrics', async t => {
  const probe = { version: 1, rx: [{ data: 'private' }], tx: [] };
  const captures = [];
  const f = fixture(t, null, ({ action }) => action === 'stop' ? Response.json({ probe, metrics: { written: 2 } }) : new Response(),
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

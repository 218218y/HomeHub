import assert from 'node:assert/strict';
import test from 'node:test';
import { bindLiveTalk } from '../public/live-talk.js';

function fixture(t, capture) {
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
      requests.push(JSON.parse(input.body));
      return new Response(null, { status: 200 });
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  const call = bindLiveTalk({ id: 'a'.repeat(24), owner: crypto.randomUUID(), buttons: { talk: button } }, status,
    value => listening.push(value));
  return { call, button, attributes, requests, listening, microphone };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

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
  assert.deepEqual(listening, []);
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

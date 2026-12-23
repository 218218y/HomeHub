import assert from 'node:assert/strict';
import test from 'node:test';
import { bindLiveTalk, speechQueue, createTalkCoordinator, playerAudioState } from '../public/live-talk.js';

test('a 180 ms reply preserves captured speech and bounds the in-flight work', async () => {
  let at = 0;
  let reply;
  const sent = [];
  const queue = speechQueue(
    batch => {
      assert.equal(reply, undefined);
      assert.ok(batch.length <= 12);
      sent.push(...batch);
      return new Promise(resolve => {
        reply = { at: at + 180, resolve };
      });
    },
    assert.fail,
    () => at,
  );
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
  assert.deepEqual(
    sent,
    Array.from({ length: sent.length }, (_, i) => i),
  );
  assert.equal(queue.stats().browserDropped, 0);
  assert.equal(queue.stats().acknowledged, sent.length);
  assert.ok(queue.stats().peakQueueMs < 240);
});

test('slow transport drops bounded stale backlog, and closing never replays it', async () => {
  let at = 0;
  const replies = [];
  const sent = [];
  const queue = speechQueue(
    batch => {
      sent.push(batch);
      return new Promise(resolve => replies.push(resolve));
    },
    assert.fail,
    () => at,
  );
  for (let index = 0; index < 28; index++) {
    at = index * 20;
    queue.push(index);
  }
  assert.equal(sent.length, 1);
  replies[0]({ dropped: 0 });
  await Promise.resolve();
  assert.deepEqual(
    sent[1],
    Array.from({ length: 12 }, (_, i) => i + 16),
  );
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
  const status = {
    toggleAttribute(name, on) {
      this.warning = on;
    },
  };
  const requests = [];
  const paths = [];
  const modules = [];
  const listening = [];
  const microphone = { requests: 0, stopped: 0, quiet: Boolean(options.quiet), error: options.captureError };
  const track = Object.assign(new EventTarget(), {
    kind: 'audio',
    muted: options.quiet === 'muted',
    stop: () => microphone.stopped++,
  });
  // Every opened stream delivers one audible block unless the test keeps it quiet.
  const speak = (level = 0.1) => {
    buffer.onmessage({ data: { samples: new Float32Array(1).fill(level), sequence: 0, startFrame: 0 } });
    credits.pop();
  };
  const globals = {
    window: Object.assign(new EventTarget(), {
      isSecureContext: true,
      AudioContext: {},
      AudioWorkletNode: {},
      AudioData: {},
      AudioEncoder: {},
    }),
    document: Object.assign(new EventTarget(), { hidden: false, hasFocus: () => options.focused !== false }),
    navigator: {
      permissions: { query: async () => ({ state: options.permission ?? 'granted' }) },
      mediaDevices: Object.assign(new EventTarget(), {
        getUserMedia() {
          microphone.requests++;
          if (microphone.error) return Promise.reject(microphone.error);
          return capture
            ? capture.then(() => ({ getTracks: () => [track] }))
            : Promise.resolve({ getTracks: () => [track] });
        },
      }),
    },
    AudioContext: class {
      constructor({ sampleRate }) {
        this.sampleRate = sampleRate;
      }
      get currentTime() {
        return audio.time;
      }
      audioWorklet = {
        addModule: async path => {
          modules.push(path);
        },
      };
      async resume() {}
      async close() {}
      createMediaStreamSource() {
        return {
          connect() {
            if (!microphone.quiet) speak();
          },
          disconnect() {},
        };
      }
    },
    AudioWorkletNode: class extends EventTarget {
      port = buffer;
      disconnect() {
        if (options.disconnectError) throw new Error('disposed');
      }
      constructor() {
        super();
        audio.node = this;
      }
    },
    AudioData: class {
      constructor(input) {
        Object.assign(this, input);
      }
      close() {
        audio.closed++;
      }
    },
    AudioEncoder: class {
      state = 'configured';
      encodeQueueSize = 0;
      constructor(callbacks) {
        audio.encoder = this;
        this.callbacks = callbacks;
      }
      encode(frame) {
        audio.encoded.push(frame.timestamp);
      }
      static async isConfigSupported() {
        return { supported: true };
      }
      configure(config) {
        audio.config = config;
      }
      close() {
        this.state = 'closed';
      }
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
    t.after(() => (original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]));
  }
  const camera = {
    id: 'a'.repeat(24),
    owner: crypto.randomUUID(),
    buttons: { talk: button },
    player: {},
    features: options.features,
  };
  const reconnects = [];
  const call = bindLiveTalk(
    camera,
    status,
    value => listening.push(value),
    () => reconnects.push(camera.player),
    () => true,
    options.coordinator,
    options.lab,
    options.mount,
    { prepare: options.prepare },
  );
  return {
    call,
    button,
    attributes,
    requests,
    listening,
    microphone,
    camera,
    reconnects,
    status,
    buffer,
    credits,
    audio,
    paths,
    modules,
    track,
    speak,
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('the dual trial captures and submits two 40 ms wideband blocks per batch', async t => {
  let needsFocus = true;
  const f = fixture(t, null, undefined, {
    features: { talkWideband: true },
    prepare() {
      const switching = needsFocus;
      needsFocus = false;
      return switching;
    },
  });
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
    f.audio.encoder.callbacks.output({
      byteLength: 2,
      timestamp: i * 40000,
      duration: 40000,
      copyTo: bytes => bytes.set([0x50, 1]),
    });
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
  assert.deepEqual(
    f.requests.map(request => request.action),
    ['start', 'frames', 'stop'],
  );
  assert.equal(f.microphone.stopped, 1);
});

test('lost stop reply retries the same lease before a second capture', async t => {
  let lost = true;
  const f = fixture(t, null, ({ action }) => {
    if (action === 'stop' && lost) {
      lost = false;
      throw new Error('lost reply');
    }
    return Response.json({ accepted: true });
  });
  const click = async () => {
    f.button.dispatchEvent(new Event('click'));
    await settle();
  };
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
  const f = fixture(t, null, ({ action }) =>
    action === 'stop'
      ? Response.json({ error: 'cameraUnavailable' }, { status: 502 })
      : Response.json({ accepted: true }),
  );
  const click = async () => {
    f.button.dispatchEvent(new Event('click'));
    await settle();
  };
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
  const { button, attributes, requests, listening, microphone, paths, modules } = fixture(t, null, undefined, {
    mount: '/apps/camera',
  });
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(paths, ['/apps/camera/api/devices/' + 'a'.repeat(24) + '/talk']);
  assert.deepEqual(modules, ['/apps/camera/assets/talk-capture.js']);
  assert.deepEqual(
    requests.map(request => request.action),
    ['start'],
  );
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
  assert.deepEqual(
    requests.map(request => request.action),
    ['start', 'stop'],
  );
  assert.deepEqual(listening, [true, false]);
  assert.equal(requests[0].generation, requests[1].generation);
  assert.equal(requests[0].lease, requests[1].lease);
  assert.equal(microphone.stopped, 1);
  assert.equal(attributes.get('aria-pressed'), 'false');
});

test('a second click while permission is pending closes a late microphone without opening the speaker', async t => {
  let grant;
  const { button, requests, listening, microphone } = fixture(
    t,
    new Promise(resolve => {
      grant = resolve;
    }),
  );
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
  assert.deepEqual(
    requests.map(request => request.action),
    ['start', 'stop'],
  );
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
  assert.deepEqual(
    requests.map(request => request.action),
    ['start'],
  );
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
  assert.deepEqual(
    requests.map(request => request.action),
    ['start', 'stop'],
  );
  assert.equal(microphone.stopped, 1);
  assert.equal(call.active(), false);
});

test('a conversation opened after a permission prompt stays open although the page is not focused', async t => {
  const { button, requests, listening, microphone } = fixture(t, undefined, undefined, { focused: false });
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(
    requests.map(request => request.action),
    ['start'],
  );
  assert.deepEqual(listening, [true]);
  assert.equal(microphone.stopped, 0);
  button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(microphone.stopped, 1);
});

test('a tab reserves the microphone before permission and releases on cancellation', async t => {
  const coordinator = createTalkCoordinator();
  let grant;
  const f = fixture(
    t,
    new Promise(resolve => {
      grant = resolve;
    }),
    undefined,
    { coordinator },
  );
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
  const f = fixture(
    t,
    null,
    ({ action }) => (action === 'stop' ? Promise.reject(new Error('lost')) : Response.json({ accepted: true })),
    { coordinator },
  );
  f.button.dispatchEvent(new Event('click'));
  await settle();
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(coordinator.acquire({}), false);
  f.call.playerClosed(f.camera.player);
  assert.equal(coordinator.acquire({}), true);
  assert.equal(f.status.hidden, true);
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
});

test('closing the picture during a call ends it without a warning, whatever the reply', async t => {
  for (const reply of [
    () => Response.json({ accepted: true, ended: true }),
    () => Response.json({ error: 'sessionExpired' }, { status: 410 }),
    () => {
      throw new Error('offline');
    },
  ]) {
    const coordinator = createTalkCoordinator();
    const f = fixture(t, null, ({ action }) => (action === 'stop' ? reply() : Response.json({ accepted: true })), {
      coordinator,
    });
    f.button.dispatchEvent(new Event('click'));
    await settle();
    f.call.stop();
    f.call.playerClosed(f.camera.player);
    assert.equal(f.status.hidden, true); // nothing flashes over the closed picture
    await settle();
    assert.equal(f.status.hidden, true);
    assert.equal(f.microphone.stopped, 1);
    assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
    assert.equal(coordinator.acquire({}), true);
  }
});

test('lab opt-in goes only on start and audio capture never enters ordinary metrics', async t => {
  const probe = { version: 1, rx: [{ data: 'private' }], tx: [] };
  const captures = [];
  const f = fixture(
    t,
    null,
    ({ action }) =>
      action === 'stop'
        ? Response.json({ accepted: true, probe, metrics: { written: 2 } })
        : Response.json({ accepted: true }),
    { lab: { consume: () => 40, received: value => captures.push(value) } },
  );
  f.button.dispatchEvent(new Event('click'));
  await settle();
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.requests[0].probe, true);
  assert.equal(f.requests[0].frameMs, 40);
  assert.equal(f.requests[1].probe, undefined);
  assert.deepEqual(captures, [probe]);
  assert.equal(f.call.metrics().worker.written, 2);
  assert.ok(!JSON.stringify(f.call.metrics()).includes('private'));
});

test('disposed media cannot prevent stop cleanup', () => {
  assert.equal(
    playerAudioState({
      video: {
        get buffered() {
          throw new Error('disposed');
        },
      },
    }),
    undefined,
  );
});

test('the visible open status agrees with the browser contract', async t => {
  const f = fixture(t);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.status.textContent, 'השיחה פתוחה');
  assert.equal(f.status.hidden, false);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.status.hidden, true);
});

test('HTTP success without an accepted receipt cannot open or release a speaker', async t => {
  let stops = 0;
  const coordinator = createTalkCoordinator();
  const f = fixture(
    t,
    null,
    ({ action }) => (action === 'start' || ++stops === 1 ? Response.json({}) : Response.json({ accepted: true })),
    { coordinator },
  );
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(
    f.requests.map(item => item.action),
    ['start', 'stop'],
  );
  assert.equal(f.microphone.stopped, 1);
  assert.equal(f.attributes.get('aria-label'), 'נסה שוב לסגור את הדיבור');
  assert.equal(coordinator.acquire({}), false);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(f.requests[1], f.requests[2]);
  assert.equal(coordinator.acquire({}), true);
});

test('a disposed capture node cannot prevent microphone or speaker cleanup', async t => {
  const f = fixture(t, null, undefined, { disconnectError: true });
  f.button.dispatchEvent(new Event('click'));
  await settle();
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.microphone.stopped, 1);
  assert.deepEqual(
    f.requests.map(item => item.action),
    ['start', 'stop'],
  );
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
});

test('an export failure does not cause a second stop or retain ownership', async t => {
  const coordinator = createTalkCoordinator();
  const f = fixture(
    t,
    null,
    ({ action }) => Response.json({ accepted: true, ...(action === 'stop' && { probe: {} }) }),
    {
      coordinator,
      lab: {
        consume: () => 20,
        received() {
          throw new Error('UI unavailable');
        },
      },
    },
  );
  f.button.dispatchEvent(new Event('click'));
  await settle();
  f.button.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
  assert.equal(coordinator.acquire({}), true);
  assert.deepEqual(
    f.requests.map(item => item.action),
    ['start', 'stop'],
  );
});

test('speech that aged upstream is discarded instead of being marked fresh by the HTTP queue', async () => {
  const sent = [];
  const queue = speechQueue(
    async batch => {
      sent.push(batch);
      return { accepted: true };
    },
    assert.fail,
    () => 1000,
  );
  queue.push('old', 241);
  for (let i = 0; i < 4; i++) queue.push(i, 20);
  await settle();
  assert.deepEqual(sent, [[0, 1, 2, 3]]);
  assert.equal(queue.stats().browserDropped, 1);
  assert.equal(queue.stats().peakQueueMs, 20);
});

test('capture delivers credits, preserves timestamps and discards stale or backlogged microphone blocks', async t => {
  const f = fixture(t);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  f.audio.time = 1;
  const block = (sequence, startFrame) =>
    f.buffer.onmessage({ data: { sequence, startFrame, samples: new Float32Array(960) } });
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
  f.button.dispatchEvent(new Event('click'));
  await settle();
});

test('a fatal AudioWorklet processor error closes the microphone and requests speaker stop immediately', async t => {
  const f = fixture(t);
  f.button.dispatchEvent(new Event('click'));
  await settle();
  f.audio.node.dispatchEvent(new Event('processorerror'));
  await settle();
  assert.deepEqual(
    f.requests.map(item => item.action),
    ['start', 'stop'],
  );
  assert.equal(f.microphone.stopped, 1);
  assert.equal(f.attributes.get('aria-label'), 'פתח דיבור דו־צדדי');
});

const actions = f => f.requests.map(item => item.action);
const click = async f => {
  f.button.dispatchEvent(new Event('click'));
  await settle();
};
// Time passes in the steps of the microphone check.
async function pass(t, ms) {
  for (let at = 0; at < ms; at += 250) {
    t.mock.timers.tick(250);
    await settle();
  }
}

const frame = (f, sequence, level = 0) => {
  const samples = new Float32Array(960).fill(level);
  f.audio.time = (sequence + 1) * 0.02;
  f.buffer.onmessage({ data: { samples, sequence, startFrame: sequence * 960 } });
  return samples;
};
const open = 'השיחה פתוחה';

test('silence never closes or delays a call, and only its status changes', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t, null, undefined, { quiet: true });
  await click(f);
  // The speaker is ready before the first word.
  assert.deepEqual(actions(f), ['start']);
  await pass(t, 5750);
  assert.equal(f.status.textContent, open);
  await pass(t, 250);
  assert.match(f.status.textContent, /^השיחה פתוחה, אבל לא נקלט קול/);
  assert.equal(f.status.warning, true);
  await pass(t, 10 * 60 * 1000);
  assert.deepEqual(actions(f), ['start']);
  assert.equal(f.call.active(), true);
  frame(f, 0, 0.1);
  assert.equal(f.status.textContent, open);
  assert.equal(f.status.warning, false);
  assert.equal(f.audio.encoded.length, 1); // the first word goes out at once
  await click(f);
  assert.deepEqual(actions(f), ['start', 'stop']);
});

test('complete silence reaches the camera as an inaudible quiet room and speech is untouched', async t => {
  const f = fixture(t);
  await click(f);
  const quiet = frame(f, 0);
  assert.ok(quiet.some(value => value !== 0));
  assert.ok(quiet.every(value => Math.abs(value) <= 1.01e-4));
  assert.ok(frame(f, 1, 0.1).every(value => value === Math.fround(0.1)));
  assert.ok(frame(f, 2, 0.001).every(value => value === Math.fround(0.001)));
  await click(f);
});

test('a muted microphone is named while the call stays open and continues when it is switched on', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t, null, undefined, { quiet: 'muted' });
  await click(f);
  assert.deepEqual(actions(f), ['start']);
  await pass(t, 250);
  f.speak(1e-5); // the end of the last sound is not a working microphone
  await pass(t, 250);
  assert.match(f.status.textContent, /^המיקרופון במחשב מכובה/);
  assert.equal(f.status.warning, true);
  f.speak(); // Chrome delivers sound before it reports the track as unmuted
  assert.equal(f.status.textContent, open);
  f.track.muted = false;
  await pass(t, 1000);
  f.track.muted = true; // switched off in the middle of the call
  await pass(t, 500);
  assert.match(f.status.textContent, /^המיקרופון במחשב מכובה/);
  f.track.muted = false;
  f.speak();
  assert.equal(f.status.textContent, open);
  assert.deepEqual(actions(f), ['start']);
  assert.equal(f.microphone.stopped, 0);
  await click(f);
  assert.deepEqual(actions(f), ['start', 'stop']);
});

test('a long silence opens the microphone once more without interrupting the call', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t, null, undefined, { quiet: true });
  await click(f);
  await pass(t, 5750);
  assert.equal(f.microphone.requests, 1);
  await pass(t, 60000);
  assert.equal(f.microphone.requests, 2);
  assert.equal(f.microphone.stopped, 1);
  assert.deepEqual(actions(f), ['start']);
  await click(f);
  assert.equal(f.microphone.stopped, 2);
});

test('a microphone that cannot be opened again leaves the working one in place', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t, null, undefined, { quiet: true });
  await click(f);
  f.microphone.error = new DOMException('Permission denied', 'NotAllowedError');
  await pass(t, 10000);
  assert.equal(f.microphone.requests, 2);
  assert.equal(f.microphone.stopped, 0);
  assert.equal(f.call.active(), true);
  await click(f);
});

test('the microphone is not opened again when that could raise a permission prompt', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t, null, undefined, { quiet: true, permission: 'prompt' });
  await click(f);
  await pass(t, 12000);
  assert.equal(f.microphone.requests, 1);
  await click(f);
});

test('a missing microphone is found when it is connected', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const missing = new DOMException('Requested device not found', 'NotFoundError');
  const f = fixture(t, null, undefined, { captureError: missing });
  await click(f);
  assert.match(f.status.textContent, /^לא נמצא מיקרופון פעיל/);
  assert.deepEqual(actions(f), []);
  f.microphone.error = undefined;
  navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  await settle();
  assert.deepEqual(actions(f), ['start']);
  assert.equal(f.status.textContent, open);
  // Pulling it out waits for a microphone instead of ending the call.
  f.microphone.error = missing;
  f.track.dispatchEvent(new Event('ended'));
  await settle();
  assert.deepEqual(actions(f), ['start', 'stop']);
  assert.match(f.status.textContent, /^לא נמצא מיקרופון פעיל/);
  f.microphone.error = undefined;
  await pass(t, 5000);
  assert.deepEqual(actions(f), ['start', 'stop', 'start']);
  assert.notEqual(f.requests[2].lease, f.requests[0].lease);
  assert.equal(f.status.textContent, open);
  await click(f);
  assert.equal(f.status.hidden, true);
});

test('a microphone that returns while the speaker is closing waits for that receipt', async t => {
  let release;
  const f = fixture(t, null, ({ action }) =>
    action === 'stop' && !release
      ? new Promise(resolve => {
          release = () => resolve(Response.json({ accepted: true }));
        })
      : Response.json({ accepted: true }),
  );
  await click(f);
  f.track.dispatchEvent(new Event('ended'));
  await settle();
  assert.equal(f.microphone.requests, 2);
  assert.deepEqual(actions(f), ['start', 'stop']);
  release();
  await settle();
  assert.deepEqual(actions(f), ['start', 'stop', 'start']);
  await click(f);
});

test('ending the call while its speaker is closing confirms the same lease', async t => {
  const coordinator = createTalkCoordinator();
  let first = true;
  const f = fixture(
    t,
    null,
    ({ action }) => {
      if (action === 'stop' && first) {
        first = false;
        return new Promise(() => {});
      }
      return Response.json({ accepted: true });
    },
    { coordinator },
  );
  await click(f);
  f.track.dispatchEvent(new Event('ended'));
  await settle();
  await click(f);
  assert.deepEqual(actions(f), ['start', 'stop', 'stop']);
  assert.equal(f.requests[2].lease, f.requests[0].lease);
  assert.equal(coordinator.acquire({}), true);
});

test('blocked microphones are explained and end the attempt', async t => {
  for (const [text, expected] of [
    ['Permission denied by system', /הגדרות הפרטיות של Windows/],
    ['Permission denied', /^דרושה הרשאת מיקרופון$/],
  ]) {
    const f = fixture(t, null, undefined, { captureError: new DOMException(text, 'NotAllowedError') });
    await click(f);
    assert.match(f.status.textContent, expected);
    assert.equal(f.call.active(), false);
    assert.deepEqual(f.listening, [true, false]);
  }
});

test('a call without any microphone does not wait forever', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const coordinator = createTalkCoordinator();
  const f = fixture(t, null, undefined, {
    coordinator,
    captureError: new DOMException('Requested device not found', 'NotFoundError'),
  });
  await click(f);
  await pass(t, 121000);
  assert.equal(f.call.active(), false);
  assert.equal(f.status.textContent, 'השיחה נסגרה כי לא נמצא מיקרופון פעיל');
  assert.deepEqual(actions(f), []);
  assert.equal(coordinator.acquire({}), true);
});

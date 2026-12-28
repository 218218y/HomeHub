import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseShortcuts,
  readShortcuts,
  setShortcut,
  shortcutLimit,
  shortcutMode,
  localShortcutSettings,
  shortcutParentOrigin,
  readShortcutHeight,
  shortcutSizeMessage,
  observeShortcutSize,
  readShortcutFrameHeight,
} from '../shared/ui/home-shortcuts.js';

import {
  completeOrder,
  moveShortcut,
  orderShortcuts,
  parseShortcutOrder,
  readShortcutOrder,
  shortcutKey,
  shortcutRows,
  writeShortcutOrder,
} from '../hub/frontend/home-shortcut-order.mts';

const packed = ids => encodeURIComponent(JSON.stringify(ids));
function browser() {
  const jar = new Map();
  globalThis.document = {
    get cookie() {
      return Array.from(jar, ([key, value]) => `${key}=${value}`).join('; ');
    },
    set cookie(value) {
      const [key, content] = value.split(';')[0].split('=');
      jar.set(key, content);
    },
  };
  globalThis.location = { port: '38733', hostname: '127.0.0.1', pathname: '/', search: '' };
  globalThis.window = {};
  window.parent = window;
  return jar;
}
test('preference parser rejects malformed, oversized and unsafe values', () => {
  assert.deepEqual(parseShortcuts(packed(['abc-1', 'abc-1', 'other:2'])), ['abc-1', 'other:2']);
  for (const value of [
    undefined,
    '%',
    packed('abc'),
    packed(['../api']),
    packed(['<script>']),
    packed([0]),
    packed(Array.from({ length: 13 }, (_, i) => 'x' + i)),
  ]) {
    assert.deepEqual(parseShortcuts(value), []);
  }
});
test('selection is isolated by port, ordered, deduplicated and removable', () => {
  browser();
  assert.equal(setShortcut(38733, 'ac1', true), true);
  assert.equal(setShortcut(38733, 'ac1', true), true);
  assert.equal(setShortcut(38733, 'ac2', true), true);
  assert.equal(setShortcut(38734, 'lamp', true), true);
  assert.deepEqual(readShortcuts(), ['ac1', 'ac2']);
  assert.deepEqual(readShortcuts(38734), ['lamp']);
  assert.equal(setShortcut(38733, 'ac1', false), true);
  assert.deepEqual(readShortcuts(), ['ac2']);
  assert.deepEqual(readShortcuts(38734), ['lamp']);
});
test('limit and storage failure are reported without overwriting existing selection', () => {
  browser();
  for (let i = 0; i < shortcutLimit; i++) assert.equal(setShortcut(38733, 'device-' + i, true), true);
  assert.equal(setShortcut(38733, 'extra', true), false);
  assert.equal(readShortcuts().length, shortcutLimit);
  assert.equal(setShortcut(0, 'bad', true), false);
  assert.equal(setShortcut(38733, 'bad/id', true), false);
  Object.defineProperty(document, 'cookie', {
    get() {
      throw Error('blocked');
    },
    set() {
      throw Error('blocked');
    },
  });
  assert.deepEqual(readShortcuts(), []);
  assert.equal(setShortcut(38733, 'new', true), false);
});
test('compact mode is only activated by an exact embedded local selection', () => {
  browser();
  location.search = '?homeShortcut=ac1';
  assert.equal(localShortcutSettings(), true);
  assert.equal(shortcutMode(), undefined);
  window.parent = {};
  assert.equal(shortcutMode(), 'ac1');
  assert.equal(localShortcutSettings(), false);
  location.search = '?homeShortcut=ac1&homeShortcut=ac2';
  assert.equal(shortcutMode(), undefined);
  location.search = '?homeShortcut=%3Cscript%3E';
  assert.equal(shortcutMode(), undefined);
  location.search = '?homeShortcut=ac1';
  location.pathname = '/apps/climate/';
  assert.equal(shortcutMode(), undefined);
  location.pathname = '/';
  location.hostname = 'example.com';
  assert.equal(shortcutMode(), undefined);
  assert.equal(setShortcut(38733, 'ac1', true), false);
});

test('shortcut resize accepts only bounded integer heights for the exact selected ID', () => {
  const message = { type: shortcutSizeMessage, id: 'ac1', height: 270 };
  assert.equal(readShortcutHeight(message, 'ac1'), 270);
  for (const invalid of [
    null,
    {},
    { ...message, type: 'other' },
    { ...message, id: 'ac2' },
    ...[0, 39, 1601, 80.5, '270', NaN, Infinity].map(height => ({ ...message, height })),
  ]) {
    assert.equal(readShortcutHeight(invalid, 'ac1'), undefined);
  }
  assert.equal(shortcutParentOrigin('http://127.0.0.1:38730'), 'http://127.0.0.1:38730');
  for (const value of [
    '*',
    'https://127.0.0.1:38730',
    'http://localhost:38730',
    'http://127.0.0.1:80',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:38730/path',
    'https://example.com',
    null,
  ]) {
    assert.equal(shortcutParentOrigin(value), undefined);
  }
});
test('size observer reports actual content changes to the explicit loopback parent only', () => {
  browser();
  location.search = '?homeShortcut=ac1&shortcutParent=http%3A%2F%2F127.0.0.1%3A38730';
  const messages = [];
  window.parent = { postMessage: (...args) => messages.push(args) };
  let callback,
    disconnected = false,
    height = 231.2;
  globalThis.ResizeObserver = class {
    constructor(fn) {
      callback = fn;
    }
    observe() {}
    disconnect() {
      disconnected = true;
    }
  };
  try {
    const dispose = observeShortcutSize({ getBoundingClientRect: () => ({ height }) });
    callback(); // unchanged size must not cause another message
    height = 192;
    callback(); // can shrink as well as grow
    assert.deepEqual(messages, [
      [{ type: shortcutSizeMessage, id: 'ac1', height: 232 }, 'http://127.0.0.1:38730'],
      [{ type: shortcutSizeMessage, id: 'ac1', height: 192 }, 'http://127.0.0.1:38730'],
    ]);
    dispose();
    assert.equal(disconnected, true);
  } finally {
    delete globalThis.ResizeObserver;
  }
});

test('parent only accepts a size update from the selected frame and service origin', () => {
  const source = {},
    origin = 'http://127.0.0.1:38733';
  const message = { source, origin, data: { type: shortcutSizeMessage, id: 'ac1', height: 290 } };
  assert.equal(readShortcutFrameHeight(message, source, origin, 'ac1'), 290);
  assert.equal(readShortcutFrameHeight(message, {}, origin, 'ac1'), undefined);
  assert.equal(readShortcutFrameHeight(message, source, 'http://127.0.0.1:38734', 'ac1'), undefined);
  assert.equal(readShortcutFrameHeight(message, source, origin, 'ac2'), undefined);
  assert.equal(readShortcutFrameHeight(message, null, origin, 'ac1'), undefined);
});

// The Hub order never overrides the per-app selection cookies.
test('global order separates apps and ports, appends newly selected devices, and ignores removed keys', () => {
  const a = { app: 'camera', port: 38737, id: 'same' },
    b = { app: 'aircare', port: 38738, id: 'same' },
    c = { app: 'camera', port: 48737, id: 'same' },
    d = { app: 'dreame', port: 38731, id: 'new:1' };
  const order = [b, a, c].map(shortcutKey);
  assert.deepEqual(orderShortcuts([a, b, d], order), [b, a, d]);
  assert.deepEqual(orderShortcuts([a, c, b], order), [b, a, c]);
  assert.equal(completeOrder([a, b, c], order), true);
  assert.equal(completeOrder([a, b, d], order), false);
  assert.equal(completeOrder([a, b, c], [order[0], order[0], order[2]]), false);
  assert.deepEqual(moveShortcut(order, order[0], 1), [order[1], order[0], order[2]]);
  assert.equal(moveShortcut(order, order[0], -1), order);
  assert.equal(moveShortcut(order, 'missing', 1), order);
});
test('global order validates persisted input and reports storage restrictions', () => {
  const key = 'camera:38737:cam:1';
  assert.deepEqual(parseShortcutOrder(JSON.stringify([key, key])), [key]);
  for (const value of [
    '{',
    '{}',
    JSON.stringify(['camera:0:cam']),
    JSON.stringify(['camera:038737:cam']),
    JSON.stringify(['unknown:38737:cam']),
    JSON.stringify(['camera:38737:../cam']),
    JSON.stringify(Array(73).fill(key)),
  ]) {
    assert.deepEqual(parseShortcutOrder(value), []);
  }
  const map = new Map();
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  assert.equal(writeShortcutOrder(storage, [key]), true);
  assert.deepEqual(readShortcutOrder(storage), [key]);
  assert.equal(writeShortcutOrder(storage, [key, key]), false);
  assert.equal(
    writeShortcutOrder(
      {
        setItem() {
          throw Error('blocked');
        },
      },
      [key],
    ),
    false,
  );
  assert.equal(
    readShortcutOrder({
      getItem() {
        throw Error('blocked');
      },
    }),
    undefined,
  );
});
test('packing spans include minimum spacing and track actual growth and shrinkage', () => {
  for (const height of [40, 150.5, 240, 365, 1644]) {
    const space = shortcutRows(height) * 8 - height;
    assert.ok(space >= 12 && space < 20);
  }
  assert.ok(shortcutRows(350) > shortcutRows(180));
});

test('gateway shortcut preferences are isolated by application on a single HTTPS port', () => {
  browser();
  const store = new Map();
  globalThis.localStorage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) };
  Object.assign(location, {
    protocol: 'https:',
    hostname: 'lan.example.test',
    port: '38739',
    origin: 'https://lan.example.test:38739',
    pathname: '/apps/climate/',
  });
  const foreign = {};
  Object.defineProperty(foreign, 'location', {
    get() {
      throw new Error('cross origin');
    },
  });
  window.parent = foreign;
  assert.equal(localShortcutSettings(), true);
  assert.equal(setShortcut(location.port, 'ac-1', true), true);
  assert.deepEqual(readShortcuts(), ['ac-1']);
  assert.equal(setShortcut('dreame', 'robot-1', true), false);
  location.pathname = '/apps/dreame/';
  assert.deepEqual(readShortcuts(), []);
  assert.equal(setShortcut(location.port, 'robot-1', true), true);
  location.search = '?homeShortcut=robot-1&shortcutParent=' + encodeURIComponent(location.origin);
  assert.equal(shortcutMode(), undefined);
  window.parent = { location: { origin: location.origin, pathname: '/' } };
  assert.equal(shortcutMode(), 'robot-1');
  assert.equal(localShortcutSettings(), false);
  assert.equal(shortcutParentOrigin(location.origin), location.origin);
  window.parent.location.pathname = '/apps/climate/';
  assert.equal(shortcutMode(), undefined);
  location.pathname = '/';
  assert.deepEqual(readShortcuts('climate'), ['ac-1']);
  assert.deepEqual(readShortcuts('dreame'), ['robot-1']);
  assert.equal(setShortcut('climate', 'ac-1', false), true);
  assert.deepEqual(readShortcuts('climate'), []);
  assert.deepEqual(readShortcuts('dreame'), ['robot-1']);
  delete globalThis.localStorage;
});

const { parseShortcutPorts, gatewayShortcutPorts, sameShortcutPorts, scopedShortcuts, shortcutAvailable } =
  await import('../hub/frontend/home-shortcut-source.mts');
const { subscribeShortcutChanges } = await import('../shared/ui/home-shortcuts.js');
const { readingFor, failedReading, startPolling } = await import('../shared/ui/react/polling.mts');
const { setTimeout: delay } = await import('node:timers/promises');
test('shortcut source scopes permissions and ports before rendering and ignores noncanonical ports', () => {
  const camera = { app: 'camera', port: 38737, id: 'cam' },
    air = { app: 'aircare', port: 38738, id: 'air' };
  assert.deepEqual(parseShortcutPorts('camera:38737,aircare:038738,lighting:3e4,dreame:80,unknown:38731'), {
    camera: 38737,
  });
  assert.deepEqual(scopedShortcuts([camera, air], { camera: 38737 }), [camera]);
  assert.deepEqual(scopedShortcuts([camera], { camera: 48737 }), []);
  const ports = gatewayShortcutPorts([{ id: 'camera' }, { id: 'lighting' }], 38739);
  assert.equal(sameShortcutPorts(ports, gatewayShortcutPorts([{ id: 'lighting' }, { id: 'camera' }], 38739)), true);
  assert.equal(sameShortcutPorts(ports, { camera: 38739 }), false);
});
test('shortcut availability requires a ready service for the exact app and port', () => {
  const item = { app: 'camera', port: 38737, id: 'cam' },
    status = { id: 'camera', port: 38737, status: 'ready', available: true };
  assert.equal(shortcutAvailable(item, status, true), true);
  assert.equal(shortcutAvailable(item, undefined, true), false);
  assert.equal(shortcutAvailable(item, { ...status, status: 'stopped' }, true), false);
  assert.equal(shortcutAvailable(item, { ...status, available: false }, true), false);
  assert.equal(shortcutAvailable(item, { ...status, port: 48737 }, false), false);
  assert.equal(shortcutAvailable(item, { ...status, id: 'lighting' }, false), false);
});
test('shortcut subscriptions react to same-document and gateway storage changes and dispose', () => {
  browser();
  globalThis.window = new EventTarget();
  window.parent = window;
  let changes = 0;
  const dispose = subscribeShortcutChanges(() => changes++);
  assert.equal(setShortcut(38733, 'ac1', true), true);
  assert.equal(changes, 1);
  const storage = key => {
    const event = new Event('storage');
    Object.defineProperty(event, 'key', { value: key });
    window.dispatchEvent(event);
  };
  storage('unrelated');
  storage('homehub.gateway.shortcuts.v1.camera');
  storage(null);
  assert.equal(changes, 3);
  dispose();
  storage(null);
  setShortcut(38733, 'ac2', true);
  assert.equal(changes, 3);
});
test('polling does not expose a previous resource as current when its reader or identity changes', () => {
  const read = async () => 1,
    other = async () => 2,
    reading = { freshness: 'current', value: 1, checkedAt: 10 };
  const observation = { read, scope: 'a', reading };
  assert.equal(readingFor(observation, read, 'a'), reading);
  assert.deepEqual(readingFor(observation, other, 'a'), { ...reading, freshness: 'refreshing' });
  assert.deepEqual(readingFor(observation, other, 'b'), { freshness: 'loading' });
});
test('polling distinguishes intentional refresh from a failed observation', async () => {
  const first = async () => 1;
  const second = async () => {
    throw new Error('service unavailable');
  };
  const previous = { freshness: 'current', value: 1, checkedAt: 10 };
  let reading = readingFor({ read: first, scope: 'same', reading: previous }, second, 'same');
  assert.deepEqual(reading, { ...previous, freshness: 'refreshing' });
  assert.deepEqual(failedReading(reading), { ...previous, freshness: 'stale' });
  const published = Promise.withResolvers();
  const dispose = startPolling(second, 100, 100, update => {
    reading = update(reading);
    published.resolve();
  });
  try {
    await published.promise;
    assert.deepEqual(reading, { ...previous, freshness: 'stale' });
    assert.deepEqual(readingFor({ read: second, scope: 'same', reading }, second, 'same'), reading);
    assert.deepEqual(readingFor({ read: second, scope: 'same', reading }, first, 'other'), { freshness: 'loading' });
    assert.deepEqual(failedReading({ freshness: 'loading' }), { freshness: 'unavailable' });
  } finally {
    dispose();
  }
});
test('polling marks a timeout stale and never accepts a late result or overlaps the same worker', async () => {
  let reading = { freshness: 'current', value: 1, checkedAt: 10 },
    reads = 0,
    complete,
    signal;
  const timedOut = Promise.withResolvers();
  const dispose = startPolling(
    async s => {
      reads++;
      signal = s;
      return new Promise(resolve => {
        complete = resolve;
      });
    },
    10,
    15,
    update => {
      reading = update(reading);
      timedOut.resolve();
    },
  );
  try {
    await timedOut.promise;
    assert.equal(signal.aborted, true);
    assert.deepEqual(reading, { freshness: 'stale', value: 1, checkedAt: 10 });
    await delay(30);
    assert.equal(reads, 1);
    complete(99);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(reading.value, 1);
  } finally {
    dispose();
  }
});
test('polling disposal fences pending reads and cancels further polling', async () => {
  let complete,
    signal,
    published = 0,
    reads = 0;
  const dispose = startPolling(
    async s => {
      reads++;
      signal = s;
      return new Promise(resolve => {
        complete = resolve;
      });
    },
    10,
    100,
    () => published++,
  );
  dispose();
  assert.equal(signal.aborted, true);
  complete(99);
  await delay(30);
  assert.equal(published, 0);
  assert.equal(reads, 1);
});

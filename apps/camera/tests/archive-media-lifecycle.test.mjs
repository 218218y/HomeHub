import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { cameraPublicAssets } from '../camera-public-assets.mts';
import { cameraErrors, checked } from '../public/camera-http.js';
import { recordingConnection, waitForMedia } from '../public/archive-media-lifecycle.js';
import { nextWindow, verifiedWindow, identicalInit } from '../public/archive-window.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
}
function stream() {
  let cancelled = 0;
  let controller;
  const body = new ReadableStream({
    start(value) {
      controller = value;
    },
    cancel() {
      cancelled++;
    },
  });
  return {
    response: new Response(body),
    close: () => controller.close(),
    get cancelled() {
      return cancelled;
    },
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('camera HTTP errors preserve a valid code and handle non-object or inherited error names', async () => {
  const ok = new Response('ok');
  assert.equal(await checked(ok), ok);
  await assert.rejects(checked(new Response('{"error":"sessionExpired"}', { status: 410 })), {
    code: 'sessionExpired',
    message: cameraErrors.sessionExpired,
  });
  for (const payload of [
    'null',
    '42',
    '[]',
    '{"error":[]}',
    '{"error":"constructor"}',
    '{"error":"__proto__"}',
    '<html>',
  ]) {
    await assert.rejects(
      checked(new Response(payload, { status: 502 })),
      error => error.constructor === Error && error.message === 'החיבור למציג אינו זמין. נסו שוב.',
    );
  }
});

test('archive view coalesces one pending connection and cancels a late response after close', async () => {
  const pending = deferred();
  const old = stream();
  let calls = 0;
  const connection = recordingConnection('/apps/camera', {
    owner: 'view-a',
    fetcher: (url, options) => {
      assert.equal(url, '/apps/camera/api/devices/id/session?view=view-a&mode=archive');
      assert.equal(options.signal.aborted, false);
      calls++;
      return pending.promise;
    },
  });
  const first = connection.open('id');
  assert.equal(connection.open('id'), first);
  await tick();
  assert.equal(calls, 1);
  connection.close();
  pending.resolve(old.response);
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(old.cancelled, 1);
});

test('old archive lease cleanup cannot invalidate a replacement view', async () => {
  const old = stream(),
    replacement = stream();
  const late = deferred();
  let calls = 0;
  const connection = recordingConnection('', {
    owner: 'view-a',
    fetcher: () => (++calls === 1 ? late.promise : Promise.resolve(replacement.response)),
  });
  const first = connection.open('id');
  await tick();
  const second = connection.open('id', true);
  assert.equal(await second, 'view-a');
  late.resolve(old.response);
  await assert.rejects(first, { name: 'AbortError' });
  await tick();
  assert.equal(connection.open('id'), second);
  assert.equal(calls, 2);
  assert.equal(old.cancelled, 1);
  assert.equal(replacement.cancelled, 0);
  connection.close();
  await tick();
  assert.equal(replacement.cancelled, 1);
});

test('pages hold a camera over a WebSocket, which reports refusals and never outlives its page', async t => {
  const sockets = [];
  class Socket extends EventTarget {
    constructor(address) {
      super();
      this.address = address;
      this.closed = false;
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
    receive(message) {
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
    }
    end() {
      this.dispatchEvent(new Event('close'));
    }
  }
  const previous = { WebSocket: globalThis.WebSocket, location: globalThis.location };
  Object.assign(globalThis, {
    WebSocket: Socket,
    location: { href: 'https://home.test/apps/camera/cameras/recordings/' },
  });
  t.after(() => Object.assign(globalThis, previous));
  const connection = recordingConnection('/apps/camera', { owner: 'view-a', timeoutMs: 40 });

  const first = connection.open('id');
  await tick();
  assert.equal(String(sockets[0].address), 'wss://home.test/apps/camera/stream?id=id&mode=archive&view=view-a');
  sockets[0].receive({ type: 'ready' });
  assert.equal(await first, 'view-a');
  assert.equal(connection.open('id'), first);
  connection.close();
  assert.equal(sockets[0].closed, true);

  const refused = connection.open('id');
  await tick();
  sockets[1].receive({ type: 'error', value: 'archiveInUse' });
  sockets[1].end();
  await assert.rejects(refused, { code: 'archiveInUse', message: cameraErrors.archiveInUse });

  // The closing handshake of an unreachable service must not extend the wait.
  const silent = connection.open('id');
  await assert.rejects(silent, { name: 'TimeoutError' });
  assert.equal(sockets[2].closed, true);

  // The camera ended the hold: the next request opens a new one.
  const ended = connection.open('id');
  await tick();
  sockets[3].receive({ type: 'ready' });
  await ended;
  sockets[3].end();
  await tick();
  const next = connection.open('id');
  await tick();
  assert.equal(sockets.length, 5);
  sockets[4].receive({ type: 'ready' });
  await next;
  connection.close();
});

test('bodyless archive response is rejected and the next open starts fresh', async () => {
  let calls = 0;
  const valid = stream();
  const connection = recordingConnection('', {
    fetcher: async () => (++calls === 1 ? new Response(null, { status: 204 }) : valid.response),
  });
  await assert.rejects(connection.open('id'), { message: cameraErrors.clipIncomplete });
  await connection.open('id');
  assert.equal(calls, 2);
  connection.close();
});

test('archive opening timeout invalidates late response and cancels its body', async () => {
  const late = deferred(),
    old = stream();
  const began = deferred();
  const connection = recordingConnection('', {
    timeoutMs: 10,
    fetcher: (_url, { signal }) => {
      signal.addEventListener('abort', () => began.resolve(), { once: true });
      return late.promise;
    },
  });
  const first = connection.open('id');
  await began.promise;
  late.resolve(old.response);
  await assert.rejects(first, { name: 'TimeoutError' });
  assert.equal(old.cancelled, 1);
});

test('media event completion followed by cancellation in the same turn cannot publish stale work', async () => {
  const target = new EventTarget(),
    controller = new AbortController();
  const ready = waitForMedia(target, 'updateend', controller.signal);
  target.dispatchEvent(new Event('updateend'));
  controller.abort();
  await assert.rejects(ready, { name: 'AbortError' });
});

test('media wait handles synchronous errors, falsy cancellation reasons and normal events', async () => {
  const target = new EventTarget(),
    controller = new AbortController();
  const error = new Error('append failed');
  await assert.rejects(
    waitForMedia(target, 'updateend', controller.signal, () => {
      throw error;
    }),
    error,
  );
  await waitForMedia(target, ['progress', 'updateend'], controller.signal, () =>
    target.dispatchEvent(new Event('progress')),
  );
  const pending = waitForMedia(target, 'updateend', controller.signal);
  controller.abort(0);
  assert.equal(
    await pending.then(
      () => 'unexpected success',
      reason => reason,
    ),
    0,
  );
  let called = false;
  await waitForMedia(target, 'updateend', controller.signal, () => {
    called = true;
  }).catch(() => {});
  assert.equal(called, false);
});

const batch = { start: 1796040000, duration: 2 };
const end = batch.start + batch.duration;
const track = { firstTick: 0, endTick: 180000, largestGap: 0, lastDuration: 3600, timescale: 90000 };
const report = {
  start: batch.start,
  speed: 1,
  firstMs: 0,
  lastMs: 1960,
  maxGapMs: 40,
  reason: 'finished',
  timing: { version: 1, indexedMs: 2000, ackMs: null, video: track, source: { absolute: true } },
};
const completion = (overrides = {}) => ({ terminal: 'complete', report: { ...report, ...overrides } });

test('archive join policy preserves verified windows but rejects incomplete receipt or mismatched tracks', () => {
  assert.equal(verifiedWindow(end, completion(), batch, 0), 'validated');
  assert.deepEqual(nextWindow('1:' + end + ':2', end, completion(), batch, 0), {
    reason: 'validated',
    next: { start: end, duration: 2, progressive: true },
  });
  for (const override of [
    { firstMs: 100 },
    { maxGapMs: 500 },
    { timing: null },
    { timing: { ...report.timing, video: { ...track, largestGap: 18000 } } },
    { timing: { ...report.timing, source: 'invalid' } },
    { timing: { ...report.timing, audio: { ...track, endTick: 90000 } } },
  ]) {
    assert.equal(nextWindow('1:' + end + ':2', end, completion(override), batch, 0).next, undefined);
  }
  assert.equal(nextWindow('1:' + (end + 1) + ':2', end, completion(), batch, 0).reason, 'invalid-offer');
  assert.equal(identicalInit(Uint8Array.of(1, 2), Uint8Array.of(1, 2)), true);
  assert.equal(identicalInit(undefined, Uint8Array.of(1, 2)), false);
  assert.equal(identicalInit(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), false);
});

test('one explicit camera asset allowlist covers source modules and their imports', async () => {
  const directory = new URL('../public/', import.meta.url);
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort();
  assert.deepEqual([...cameraPublicAssets].sort(), files);
  const available = new Set([
    ...cameraPublicAssets,
    'runtime.js',
    'camera-shell.js',
    'presentation.js',
    'pointer-reorder.js',
    'home-shortcuts.js',
    'theme.js',
  ]);
  for (const file of files.filter(name => name.endsWith('.js'))) {
    const source = await readFile(new URL(file, directory), 'utf8');
    for (const match of source.matchAll(/(?:from\s+|import\s+)['"]\.\/([^'"]+)['"]/g)) {
      assert.ok(available.has(match[1]), `${file} imports unregistered ${match[1]}`);
    }
  }
});

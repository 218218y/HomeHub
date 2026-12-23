import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { archiveQueue } from '../archive-queue.mjs';
import { playbackOptions, requireArchiveSession } from '../archive-request.mts';
import { bindDeviceSession } from '../device-session.mjs';

test('direct playback accepts framed seek and speed and rejects unsupported parameter combinations', () => {
  for (const view of ['', '&view=11111111-1111-1111-1111-111111111111']) {
    const query = new URLSearchParams('offset=4500&speed=16&stream=1&continuous=1&receipt=1' + view);
    assert.deepEqual(playbackOptions(query, 10), {
      offset: 4500,
      speed: 16,
      framed: true,
      continuous: true,
      receipt: true,
    });
  }
  for (const query of [
    'offset=10000',
    'speed=4',
    'speed=2&stream=1',
    'offset=1&offset=2',
    'continuous=1',
    'stream=0',
    'receipt=1',
    'unknown=1',
  ]) {
    assert.throws(() => playbackOptions(new URLSearchParams(query), 10), { status: 400 });
  }
});

test('a queued archive command refuses a replacement session even when the owner matches', async () => {
  const queue = archiveQueue();
  const gate = Promise.withResolvers();
  const signal = new AbortController().signal;
  const expected = { id: 'lens', owner: 'owner', closing: false };
  let current = expected;
  const first = queue.run('camera', signal, () => gate.promise);
  const result = assert.rejects(
    queue.run('camera', signal, () => requireArchiveSession(current, expected, 'lens', 'owner')),
    { message: 'sessionExpired', status: 410 },
  );
  current = { ...expected };
  gate.resolve();
  await first;
  await result;
});

function fakeWorker() {
  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null,
    signalCode: null,
  });
  const { promise: done, resolve } = Promise.withResolvers();
  const commands = new EventEmitter();
  worker.kill = () => {
    worker.exitCode = 0;
    worker.stdout.end();
    worker.emit('close');
    resolve(null);
  };
  worker.stdin.on('end', worker.kill);
  worker.stdin.on('data', bytes => commands.emit('command', JSON.parse(bytes)));
  function packet(kind, id, payload = '') {
    const bytes = Buffer.from(payload);
    const header = Buffer.alloc(9);
    header[0] = kind.charCodeAt(0);
    header.writeUInt32BE(id, 1);
    header.writeUInt32BE(bytes.length, 5);
    worker.stdout.write(Buffer.concat([header, bytes]));
  }
  return { worker, done, commands, packet };
}

test('a missing catalogue acknowledgement fences SD without closing the live pipe', async () => {
  const fixture = fakeWorker();
  const lifetime = new AbortController();
  const received = [];
  const session = bindDeviceSession(fixture, {
    signal: lifetime.signal,
    catalogTimeout: 20,
    onLive: (kind, bytes) => received.push([kind, bytes.toString()]),
  });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    fixture.packet('F', 0, 'video/mp4');
    await session.ready;
    const sent = once(fixture.commands, 'command');
    const timeout = assert.rejects(session.command('catalog', {}, lifetime.signal), { message: 'timedOut' });
    const [{ id }] = await sent;
    await timeout;
    fixture.packet('J', id, '{"clips":[],"partial":false}');
    fixture.packet('M', 0, 'live video');
    await assert.rejects(session.command('catalog', {}, lifetime.signal), { message: 'sessionExpired' });
    await assert.rejects(session.command('play', {}, lifetime.signal), { message: 'sessionExpired' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(received, [
      ['F', 'video/mp4'],
      ['M', 'live video'],
    ]);
    assert.equal(session.closing, false);
  } finally {
    clearTimeout(keepAlive);
    lifetime.abort();
    await session.closed;
  }
});

test('a connected direct session awaiting first media is distinguished from an opening timeout', async () => {
  for (const [connected, message] of [
    [false, 'timedOut'],
    [true, 'initialFrameTimeout'],
  ]) {
    const fixture = fakeWorker();
    // Keep the test alive for the unref'ed production deadline.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      const session = bindDeviceSession(fixture, { signal: new AbortController().signal, openTimeout: 15 });
      if (connected) fixture.packet('R', 0);
      await assert.rejects(session.ready, { message, status: 504 });
      await session.closed;
      assert.equal(fixture.worker.exitCode, 0);
    } finally {
      clearTimeout(keepAlive);
    }
  }
});

test('closing before activation discards late packets and never creates a ready session', async () => {
  const fixture = fakeWorker();
  const lifetime = new AbortController();
  const received = [];
  const session = bindDeviceSession(fixture, { signal: lifetime.signal, onLive: kind => received.push(kind) });
  lifetime.abort();
  fixture.packet('R', 0);
  fixture.packet('F', 0, 'video/mp4');
  await assert.rejects(session.ready, { message: 'sessionExpired' });
  assert.deepEqual(received, []);
});

test('one-shot playback holds the command until the device acknowledges cancellation', async () => {
  const fixture = fakeWorker();
  const client = new AbortController();
  const signal = new AbortController().signal;
  const session = bindDeviceSession(fixture, { signal, review: true, keepIdle: false });
  fixture.packet('J', 0);
  await session.ready;
  const issued = once(fixture.commands, 'command');
  const value = Promise.withResolvers();
  const playing = session.command(
    'play',
    { start: 1794434100, duration: 60, offset: 4000, speed: 4 },
    client.signal,
    (kind, frame, pipeSignal) => {
      value.resolve({ kind, frame: frame.toString(), pipeSignal });
    },
  );
  const [{ id, operation, offset, speed }] = await issued;
  assert.deepEqual({ operation, offset, speed }, { operation: 'play', offset: 4000, speed: 4 });
  fixture.packet('F', id, 'video/mp4');
  const { kind, frame, pipeSignal } = await value.promise;
  assert.deepEqual({ kind, frame }, { kind: 'F', frame: 'video/mp4' });
  const cancelled = once(fixture.commands, 'command');
  let rejected = false;
  playing.catch(() => {
    rejected = true;
  });
  client.abort();
  assert.deepEqual((await cancelled)[0], { operation: 'cancel', id });
  assert.equal(pipeSignal.aborted, true);
  assert.equal(rejected, false);
  fixture.packet('E', id, 'cameraCancelled');
  await assert.rejects(playing, { status: 504 });
  await session.stop();
  assert.equal(session.closing, true);
});

test('playback cancels if the command signal aborts during a synchronous pipe write', async () => {
  const fixture = fakeWorker();
  const client = new AbortController();
  const lifetime = new AbortController();
  const session = bindDeviceSession(fixture, { signal: lifetime.signal, review: true });
  fixture.packet('J', 0);
  await session.ready;
  const seen = [];
  fixture.commands.on('command', command => {
    seen.push(command.operation);
    if (command.operation === 'play') client.abort();
    if (command.operation === 'cancel') fixture.packet('E', command.id, 'cameraCancelled');
  });
  try {
    await assert.rejects(session.command('play', { start: 1794434100, duration: 60 }, client.signal), { status: 504 });
    assert.deepEqual(seen, ['play', 'cancel']);
  } finally {
    await session.stop();
  }
});

test('a malformed worker continuation rejects instead of completing the archive response', async () => {
  const fixture = fakeWorker();
  const signal = new AbortController().signal;
  const session = bindDeviceSession(fixture, { signal, review: true });
  fixture.packet('J', 0);
  await session.ready;
  try {
    for (const [payload, expected] of [['', undefined], ['1794434160', 1794434160], ['0'], ['4294967296'], ['bad']]) {
      const issued = once(fixture.commands, 'command');
      const play = session.command('play', { start: 1794434100, duration: 60 }, signal);
      const [{ id }] = await issued;
      fixture.packet('X', id, payload);
      if (payload && expected === undefined) await assert.rejects(play, { message: 'clipIncomplete' });
      else assert.equal(await play, expected);
    }
  } finally {
    await session.stop();
  }
});

test('direct live read failure is retained after the worker exits normally or is cancelled', async () => {
  for (const [payload, expected] of [
    ['liveReadTimeout', 'liveReadTimeout'],
    ['untrusted private proof', 'cameraUnavailable'],
  ]) {
    const fixture = fakeWorker();
    const received = [];
    const session = bindDeviceSession(fixture, {
      signal: new AbortController().signal,
      onLive: kind => received.push(kind),
    });
    fixture.packet('F', 0, 'video/mp4');
    await session.ready;
    fixture.packet('E', 0, payload);
    const failure = await session.closed;
    assert.equal(failure.message, expected);
    assert.deepEqual(received, ['F']);
    assert.equal(fixture.worker.exitCode, 0);
  }
});

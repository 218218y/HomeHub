import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { DeviceError } from '../device-protocol.mts';
import { createSharedLive } from '../shared-live.mts';

function packet(stdout, kind, id, text) {
  const body = Buffer.from(text);
  const header = Buffer.alloc(9);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(body.length, 5);
  stdout.write(Buffer.concat([header, body]));
}

test('shared playback attaches each lens, fences reattachments and drains the worker once', async () => {
  const worker = { stdin: new PassThrough(), stdout: new PassThrough() };
  const ended = Promise.withResolvers();
  const commands = [];
  let closes = 0;
  worker.stdin.on('data', bytes => commands.push(JSON.parse(bytes.toString())));
  worker.stopCameraTool = () => {
    worker.stdout.end();
    ended.resolve(null);
  };
  const group = createSharedLive(
    async () => ({ worker, done: ended.promise }),
    () => closes++,
  );
  const a = new AbortController(),
    b = new AbortController(),
    c = new AbortController();
  const frames = [[], [], []];
  const open = (lens, owner, signal, index, tab, quality) =>
    group.watch({ lens }, owner, signal, (kind, bytes) => frames[index].push(bytes.toString()), tab, quality);
  const first = open('0', 'a', a.signal, 0, 'tab-a', 'high');
  packet(worker.stdout, 'J', 0, '1');
  await setImmediate();
  assert.equal(group.ownedByTab('tab-a'), true);
  const second = open('1', 'b', b.signal, 1, 'tab-b', 'low');
  await setImmediate();
  assert.deepEqual(
    commands.map(({ operation, lens }) => [operation, lens]),
    [
      ['attach', '0'],
      ['attach', '1'],
    ],
  );
  const [left, right] = commands;
  assert.equal(left.liveQuality, 'high');
  assert.equal(right.liveQuality, 'low');
  packet(worker.stdout, 'F', left.id, 'left');
  packet(worker.stdout, 'M', left.id, '0000ftyp');
  packet(worker.stdout, 'F', right.id, 'right');
  await setImmediate();
  assert.equal(group.ownedByTab('tab-a'), false);
  assert.throws(() => group.step({ lens: '0' }, 'a', a.signal, 'up'), /cameraInUse/);
  packet(worker.stdout, 'M', left.id, '0000moof');
  await setImmediate();
  assert.throws(() => group.step({ lens: '0' }, 'b', b.signal, 'up'), /cameraInUse/);
  const move = group.step({ lens: '0' }, 'a', a.signal, 'up');
  assert.equal(commands.at(-1).operation, 'sharedStep');
  packet(worker.stdout, 'J', commands.at(-1).id, '');
  await move;
  // A newer movement takes the place of the last one, and the arrows stop both.
  await assert.rejects(group.angle({ lens: '1' }, 'b', b.signal), /cameraInUse/);
  const target = { angle: 38, elevation: 47.5 };
  const older = assert.rejects(group.angle({ lens: '0' }, 'a', a.signal, { angle: 1, elevation: 2 }), /cameraUnav/);
  const olderId = commands.at(-1).id;
  const newer = group.angle({ lens: '0' }, 'a', a.signal, target);
  assert.deepEqual([commands.at(-1).operation, commands.at(-1).target], ['sharedAngle', target]);
  const newerId = commands.at(-1).id;
  packet(worker.stdout, 'E', olderId, 'cameraUnavailable');
  await older;
  const nudge = group.step({ lens: '0' }, 'a', a.signal, 'up');
  packet(worker.stdout, 'J', commands.at(-1).id, '');
  await nudge;
  packet(worker.stdout, 'J', newerId, JSON.stringify(target));
  assert.deepEqual(await newer, target);
  packet(worker.stdout, 'M', right.id, '0000moof');
  await setImmediate();
  await assert.rejects(group.quality({ lens: '1' }, 'b', 'wrong-tab', b.signal, 'high'), /cameraInUse/);
  const q1 = group.quality({ lens: '0' }, 'a', 'tab-a', a.signal, 'low');
  const q2 = group.quality({ lens: '1' }, 'b', 'tab-b', b.signal, 'high');
  await setImmediate();
  assert.equal(commands.at(-1).operation, 'sharedQuality');
  assert.equal(commands.at(-1).lens, '0');
  assert.equal(commands.at(-1).liveQuality, 'low');
  packet(worker.stdout, 'J', commands.at(-1).id, '');
  await q1;
  await setImmediate();
  assert.equal(commands.at(-1).operation, 'sharedQuality');
  assert.equal(commands.at(-1).lens, '1');
  assert.equal(commands.at(-1).liveQuality, 'high');
  packet(worker.stdout, 'J', commands.at(-1).id, '');
  await q2;

  a.abort();
  await first;
  assert.equal(commands.at(-1).operation, 'detach');
  assert.equal(group.stopping, false);
  const resumed = open('0', 'c', c.signal, 2);
  const fresh = commands.at(-1);
  assert.notEqual(fresh.id, left.id);
  packet(worker.stdout, 'M', left.id, 'stale');
  packet(worker.stdout, 'M', right.id, 'right continued');
  packet(worker.stdout, 'F', fresh.id, 'left returned');
  await setImmediate();
  assert.deepEqual(frames, [
    ['left', '0000ftyp', '0000moof'],
    ['right', '0000moof', 'right continued'],
    ['left returned'],
  ]);
  b.abort();
  c.abort();
  await Promise.all([resumed, second, group.closed]);
  assert.equal(closes, 1);
});

test('shared authentication failure reaches both lenses and the physical release observer', async () => {
  const worker = { stdin: new PassThrough(), stdout: new PassThrough() };
  const ended = Promise.withResolvers();
  worker.stopCameraTool = () => worker.stdin.end();
  const errors = [];
  const group = createSharedLive(
    async () => ({ worker, done: ended.promise }),
    error => errors.push(error),
  );
  const signal = new AbortController().signal;
  const first = group.watch({ lens: '0' }, 'motor', signal, () => {});
  const second = group.watch({ lens: '1' }, 'fixed', signal, () => {});
  const rejection = Promise.all([
    assert.rejects(first, /deviceAuthentication/),
    assert.rejects(second, /deviceAuthentication/),
  ]);
  const failure = new DeviceError('deviceAuthentication');
  ended.resolve(failure);
  worker.stdout.end();
  await Promise.all([rejection, group.closed]);
  assert.deepEqual(errors, [failure]);
});

test('established dual-lens read failure reaches both views and the physical release observer without exposing raw data', async () => {
  const worker = { stdin: new PassThrough(), stdout: new PassThrough() };
  const ended = Promise.withResolvers();
  const commands = [];
  const releases = [];
  worker.stdin.on('data', bytes => commands.push(JSON.parse(bytes.toString())));
  worker.stopCameraTool = () => {
    worker.stdout.end();
    ended.resolve(null);
  };
  const group = createSharedLive(
    async () => ({ worker, done: ended.promise }),
    error => releases.push(error),
  );
  const signal = new AbortController().signal;
  const first = group.watch({ lens: '0' }, 'motor', signal, () => {});
  const second = group.watch({ lens: '1' }, 'fixed', signal, () => {});
  const rejected = Promise.all([
    assert.rejects(first, { message: 'livePeerClosed' }),
    assert.rejects(second, { message: 'livePeerClosed' }),
  ]);
  packet(worker.stdout, 'J', 0, '1');
  await setImmediate();
  const [left, right] = commands;
  packet(worker.stdout, 'M', left.id, '0000moof');
  packet(worker.stdout, 'M', right.id, '0000moof');
  packet(worker.stdout, 'E', left.id, 'livePeerClosed');
  packet(worker.stdout, 'E', right.id, 'livePeerClosed');
  await Promise.all([rejected, group.closed]);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].message, 'livePeerClosed');
});

test('unknown worker error text is redacted rather than sent to a shared live client', async () => {
  const worker = { stdin: new PassThrough(), stdout: new PassThrough() };
  const ended = Promise.withResolvers();
  const commands = [];
  worker.stdin.on('data', bytes => commands.push(JSON.parse(bytes.toString())));
  worker.stopCameraTool = () => {
    worker.stdout.end();
    ended.resolve(null);
  };
  const group = createSharedLive(
    async () => ({ worker, done: ended.promise }),
    () => {},
  );
  const promise = group.watch({ lens: '0' }, 'motor', new AbortController().signal, () => {});
  const rejected = assert.rejects(promise, { message: 'cameraUnavailable' });
  packet(worker.stdout, 'J', 0, '1');
  await setImmediate();
  packet(worker.stdout, 'E', commands[0].id, 'untrusted private proof');
  await Promise.all([rejected, group.closed]);
});

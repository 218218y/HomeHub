import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { bindDeviceSession } from '../device-session.mts';
import { supportsTalk, talkCommand, otherTalkActive } from '../camera-talk.mts';

test('qualified talk is bound to the native view, accepts bounded packets and checks expiry', async () => {
  const id = 'e'.repeat(24);
  const target = { talk: true, direct: true, lens: '0' };
  const view = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const action = (fields = {}) => ({ action: 'frames', view, lease, generation: 1, packets: ['+AE='], ...fields });
  const calls = [];
  const session = {
    id,
    owner: view,
    talk: true,
    command(name, input) {
      calls.push([name, input]);
      return { accepted: true };
    },
  };
  const signal = new AbortController().signal;
  assert.equal(supportsTalk({ ...target, talk: undefined }), false);
  assert.equal(supportsTalk({ ...target, direct: false }), false);
  assert.equal(supportsTalk({ ...target, lens: '1' }), false);
  assert.equal(supportsTalk(target), true);
  await assert.rejects(talkCommand(session, id, action({ view: crypto.randomUUID() }), signal), { status: 410 });
  await assert.rejects(talkCommand(session, id, action({ packets: ['A==='] }), signal), { status: 400 });
  await assert.rejects(talkCommand(session, id, action({ packets: Array(13).fill('AA==') }), signal), { status: 400 });
  await assert.rejects(talkCommand(session, id, action(), signal), { status: 410 });
  await talkCommand(session, id, action({ action: 'start', packets: undefined }), signal);
  assert.deepEqual(await talkCommand(session, id, action(), signal), { accepted: true });
  assert.deepEqual(calls, [
    ['talkStart', { talkLease: lease }],
    ['talkFrames', { talkLease: lease, talkFrames: ['+AE='] }],
  ]);
  session.closing = true;
  await assert.rejects(talkCommand(session, id, action(), signal), { status: 410 });
});

test('closing the picture confirms the speaker only after its worker has left the camera', async () => {
  const id = 'e'.repeat(24),
    view = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const signal = new AbortController().signal;
  const stop = { action: 'stop', view, lease, generation: 1 };
  const ended = { accepted: true, ended: true };
  for (const order of ['picture first', 'stop first']) {
    const closed = Promise.withResolvers();
    let leave;
    const session = {
      id,
      owner: view,
      talk: true,
      closing: false,
      closed: closed.promise,
      command: name =>
        name === 'talkStop'
          ? new Promise((_, reject) => {
              leave = reject;
            })
          : { accepted: true },
    };
    await talkCommand(session, id, { ...stop, action: 'start' }, signal);
    if (order === 'picture first') session.closing = true;
    let reply;
    const stopping = talkCommand(session, id, stop, signal).then(value => {
      reply = value;
    });
    session.closing = true;
    leave?.(new Error('worker left'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reply, undefined, order);
    closed.resolve();
    await stopping;
    assert.deepEqual(reply, ended, order);
  }
  // The session may already be gone, or belong to a newer view of the camera.
  assert.deepEqual(await talkCommand(undefined, id, stop, signal), ended);
  const other = { id, owner: crypto.randomUUID(), talk: true, command: assert.fail };
  assert.deepEqual(await talkCommand(other, id, stop, signal), ended);
  await assert.rejects(talkCommand(undefined, id, { ...stop, action: 'start' }, signal), { status: 410 });
});

test('a real viewing session that is closed during a call waits for its worker and confirms', async () => {
  const id = 'd'.repeat(24),
    view = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const viewing = new AbortController(),
    exited = Promise.withResolvers();
  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: assert.fail,
  });
  const send = (kind, command, text) => {
    const header = Buffer.alloc(9);
    header.write(kind);
    header.writeUInt32BE(command, 1);
    header.writeUInt32BE(text.length, 5);
    worker.stdout.write(Buffer.concat([header, Buffer.from(text)]));
  };
  const commands = [];
  worker.stdin.on('data', bytes => {
    for (const line of bytes.toString().trim().split('\n')) {
      const command = JSON.parse(line);
      commands.push(command.operation);
      // Leaving the camera overtakes the reply to the stop command.
      if (command.operation === 'talkStart') send('J', command.id, '{"accepted":true}');
    }
  });
  let left = false;
  worker.stdin.on('end', () =>
    setTimeout(() => {
      left = true;
      worker.exitCode = 0;
      worker.stdout.end();
      worker.emit('close');
      exited.resolve(null);
    }, 40),
  );
  const session = Object.assign(bindDeviceSession({ worker, done: exited.promise }, { signal: viewing.signal }), {
    id,
    owner: view,
    talk: true,
  });
  send('F', 0, '');
  await session.ready;
  const signal = new AbortController().signal;
  const call = action => talkCommand(session, id, { action, view, lease, generation: 1 }, signal);
  await call('start');
  const stopping = call('stop');
  await new Promise(resolve => setImmediate(resolve));
  viewing.abort();
  assert.deepEqual(await stopping, { accepted: true, ended: true });
  assert.equal(left, true);
  assert.deepEqual(commands, ['talkStart', 'talkStop']);
  assert.deepEqual(await call('stop'), { accepted: true, ended: true });
});

test('a stop that arrives before start fences that turn without closing a later one', async () => {
  const id = 'f'.repeat(24);
  const owner = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const next = crypto.randomUUID();
  const signal = new AbortController().signal;
  const commands = [];
  const session = {
    id,
    owner,
    talk: true,
    command(name) {
      commands.push(name);
      return { accepted: true };
    },
  };
  const send = (action, generation = 1, key = lease) =>
    talkCommand(session, id, { action, generation, lease: key, view: owner }, signal);
  await send('stop');
  await assert.rejects(send('start'), { status: 410 });
  await send('start', 2, next);
  await assert.rejects(send('stop'), { status: 410 });
  await send('stop', 2, next);
  await send('stop', 2, next);
  assert.deepEqual(commands, ['talkStop', 'talkStart', 'talkStop']);
});

test('PCMA requires a matching client and validates the 40 ms packet size before forwarding', async () => {
  const id = 'a'.repeat(24),
    owner = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const calls = [];
  const session = {
    id,
    owner,
    talk: true,
    talkPCMA: true,
    command(name, body) {
      calls.push([name, body]);
      return { accepted: true };
    },
  };
  const send = (action, extra) => talkCommand(session, id, { action, view: owner, lease, generation: 1, ...extra });
  const packet = Buffer.alloc(320, 0xd5).toString('base64');
  await assert.rejects(send('start'), { status: 400 });
  await assert.rejects(send('start', { codec: 'pcma', probe: true, frameMs: 20 }), { status: 400 });
  assert.deepEqual(calls, []);
  await send('start', { codec: 'pcma' });
  await assert.rejects(send('frames', { packets: ['+AE='] }), { status: 400 });
  await assert.rejects(send('frames', { packets: Array(7).fill(packet) }), { status: 400 });
  await send('frames', { packets: [packet, packet] });
  await send('stop');
  assert.deepEqual(calls, [
    ['talkStart', { talkLease: lease }],
    ['talkFrames', { talkLease: lease, talkFrames: [packet, packet] }],
    ['talkStop', { talkLease: lease }],
  ]);
});

test('an unconfirmed stop blocks a new speaker turn until the same stop succeeds', async () => {
  const id = '7'.repeat(24);
  const owner = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const next = crypto.randomUUID();
  const signal = new AbortController().signal;
  let stopFailed = false;
  const session = {
    id,
    owner,
    talk: true,
    async command(name) {
      if (name === 'talkStop' && !stopFailed) {
        stopFailed = true;
        throw new Error('stop write failed');
      }
      return { accepted: true };
    },
  };
  const send = (action, generation = 1, key = lease) =>
    talkCommand(session, id, { action, generation, lease: key, view: owner }, signal);
  await send('start');
  await assert.rejects(send('stop'), /stop write failed/);
  await assert.rejects(send('start', 2, next), { status: 409 });
  await send('stop');
  await send('start', 2, next);
});

test('a second camera in the same tab cannot race an opening or unconfirmed speaker', () => {
  const session = { tab: 'tab-a' };
  const other = { tab: 'tab-a', talkTurn: { state: 'opening' } };
  const unrelated = { tab: 'tab-b', talkTurn: { state: 'open' } };
  assert.equal(otherTalkActive([session, other, unrelated], session), true);
  other.talkTurn.state = 'unconfirmed';
  assert.equal(otherTalkActive([session, other, unrelated], session), true);
  other.talkTurn.state = 'stopped';
  assert.equal(otherTalkActive([session, other, unrelated], session), false);
});

test('packetization trial requires explicit lab opt-in; cached stop excludes captured speech', async () => {
  const id = 'e'.repeat(24),
    owner = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const calls = [];
  const capture = { version: 1, rx: [{ data: 'private' }] };
  const session = {
    id,
    owner,
    talk: true,
    async command(name, fields) {
      calls.push([name, fields]);
      return name === 'talkStop' ? { accepted: true, probe: capture } : { accepted: true };
    },
  };
  const signal = new AbortController().signal;
  const send = (action, extra = {}) =>
    talkCommand(session, id, { action, view: owner, lease, generation: 1, ...extra }, signal);
  await assert.rejects(send('start', { frameMs: 40 }), { status: 400 });
  await assert.rejects(send('start', { probe: true, frameMs: 60 }), { status: 400 });
  await send('start', { probe: true, frameMs: 40 });
  assert.deepEqual(calls[0], ['talkStart', { talkLease: lease, talkProbe: true, talkFrameMs: 40 }]);
  await assert.rejects(send('frames', { packets: ['+AE='], probe: true }), { status: 400 });
  assert.deepEqual((await send('stop')).probe, capture);
  assert.deepEqual(await send('stop'), { accepted: true });
});

test('overlapping stop requests cannot receive the same private diagnostic capture', async () => {
  const id = 'e'.repeat(24),
    owner = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const signal = new AbortController().signal;
  const capture = { version: 1, rx: [{ data: 'private' }] };
  const pending = Promise.withResolvers();
  let stops = 0;
  const session = {
    id,
    owner,
    talk: true,
    command(name) {
      if (name === 'talkStop') {
        stops++;
        return pending.promise;
      }
      return { accepted: true };
    },
  };
  const send = (action, extra = {}) =>
    talkCommand(session, id, { action, view: owner, lease, generation: 1, ...extra }, signal);
  await send('start', { probe: true });
  const first = send('stop');
  const concurrent = send('stop');
  pending.resolve({ accepted: true, probe: capture });
  assert.deepEqual((await first).probe, capture);
  assert.deepEqual(await concurrent, { accepted: true });
  assert.deepEqual(await send('stop'), { accepted: true });
  assert.equal(stops, 1);
});

test('a missing worker receipt never opens or releases the server-side talk turn', async () => {
  const id = 'e'.repeat(24),
    owner = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const signal = new AbortController().signal;
  let valid = false;
  const session = {
    id,
    owner,
    talk: true,
    command() {
      return valid ? { accepted: true } : {};
    },
  };
  const send = action => talkCommand(session, id, { action, view: owner, lease, generation: 1 }, signal);
  await assert.rejects(send('start'), { status: 502 });
  assert.equal(session.talkTurn.state, 'unconfirmed');
  await assert.rejects(send('stop'), { status: 502 });
  assert.equal(session.talkTurn.state, 'unconfirmed');
  valid = true;
  await send('stop');
  assert.equal(session.talkTurn.state, 'stopped');
});

test('a normal conversation never publishes an unsolicited probe, even if returned by the worker', async () => {
  const id = 'e'.repeat(24),
    owner = crypto.randomUUID(),
    lease = crypto.randomUUID();
  const signal = new AbortController().signal;
  const session = {
    id,
    owner,
    talk: true,
    command() {
      return { accepted: true, probe: { rx: [{ data: 'private' }] } };
    },
  };
  const send = (action, extra = {}) =>
    talkCommand(session, id, { action, view: owner, lease, generation: 1, ...extra }, signal);
  assert.deepEqual(await send('start'), { accepted: true });
  assert.deepEqual(await send('frames', { packets: ['+AE='] }), { accepted: true });
  assert.deepEqual(await send('stop'), { accepted: true });
});

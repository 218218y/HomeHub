import assert from 'node:assert/strict';
import test from 'node:test';
import { supportsTalk, talkCommand } from '../camera-talk.mjs';

test('qualified talk is bound to the native view, accepts bounded packets and checks expiry', async () => {
  const id = 'e'.repeat(24);
  const target = { talk: true, direct: true, lens: '0' };
  const view = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const action = (fields = {}) => ({ action: 'frames', view, lease, generation: 1, packets: ['+AE='], ...fields });
  const calls = [];
  const session = { id, owner: view, talk: true, command(name, input) { calls.push([name, input]); return { accepted: true }; } };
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
  assert.deepEqual(calls, [['talkStart', { talkLease: lease }], ['talkFrames', { talkLease: lease, talkFrames: ['+AE='] }]]);
  session.closing = true;
  await assert.rejects(talkCommand(session, id, action({ action: 'stop', packets: undefined }), signal), { status: 410 });
});

test('a stop that arrives before start fences that turn without closing a later one', async () => {
  const id = 'f'.repeat(24);
  const owner = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const next = crypto.randomUUID();
  const signal = new AbortController().signal;
  const commands = [];
  const session = { id, owner, talk: true, command(name) { commands.push(name); return { accepted: true }; } };
  const send = (action, generation = 1, key = lease) => talkCommand(session, id,
    { action, generation, lease: key, view: owner }, signal);
  await send('stop');
  await assert.rejects(send('start'), { status: 410 });
  await send('start', 2, next);
  await assert.rejects(send('stop'), { status: 410 });
  await send('stop', 2, next);
  await send('stop', 2, next);
  assert.deepEqual(commands, ['talkStop', 'talkStart', 'talkStop']);
});

test('an unconfirmed stop blocks a new speaker turn until the same stop succeeds', async () => {
  const id = '7'.repeat(24);
  const owner = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const next = crypto.randomUUID();
  const signal = new AbortController().signal;
  let stopFailed = false;
  const session = { id, owner, talk: true, async command(name) {
    if (name === 'talkStop' && !stopFailed) {
      stopFailed = true;
      throw new Error('stop write failed');
    }
    return { accepted: true };
  } };
  const send = (action, generation = 1, key = lease) => talkCommand(session, id,
    { action, generation, lease: key, view: owner }, signal);
  await send('start');
  await assert.rejects(send('stop'), /stop write failed/);
  await assert.rejects(send('start', 2, next), { status: 409 });
  await send('stop');
  await send('start', 2, next);
});

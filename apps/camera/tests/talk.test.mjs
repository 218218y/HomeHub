import assert from 'node:assert/strict';
import test from 'node:test';
import { talkCommand, talkTrial } from '../camera-talk.mjs';

test('talk trial binds one camera and its native view, accepts bounded packets and checks expiry', async () => {
  const id = 'e'.repeat(24);
  const target = { model: 'mxiang.camera.moc006', direct: true, lens: '0' };
  const view = crypto.randomUUID();
  const lease = crypto.randomUUID();
  const action = (fields = {}) => ({ action: 'frames', view, lease, packets: ['+AE='], ...fields });
  const calls = [];
  const session = { id, owner: view, talk: true, command(name, input) { calls.push([name, input]); return { accepted: true }; } };
  const signal = new AbortController().signal;
  assert.equal(talkTrial(id, target, ''), false);
  assert.equal(talkTrial(id, { ...target, lens: '1' }, id), false);
  assert.equal(talkTrial(id, target, id), true);
  await assert.rejects(talkCommand(session, id, action({ view: crypto.randomUUID() }), signal), { status: 410 });
  await assert.rejects(talkCommand(session, id, action({ packets: ['A==='] }), signal), { status: 400 });
  await assert.rejects(talkCommand(session, id, action({ packets: Array(5).fill('AA==') }), signal), { status: 400 });
  assert.deepEqual(await talkCommand(session, id, action(), signal), { accepted: true });
  assert.deepEqual(calls, [['talkFrames', { talkLease: lease, talkFrames: ['+AE='] }]]);
  session.closing = true;
  await assert.rejects(talkCommand(session, id, action({ action: 'stop', packets: undefined }), signal), { status: 410 });
});

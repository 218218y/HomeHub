import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ControlPlane } from '../../platform/cluster/control-plane.mts';
import { simulateDreameHandoff } from '../../platform/cluster/dreame-lan.mts';
import { homeSettings } from '../../platform/home-settings.mts';

const device = randomUUID();
const envelope = { v: 1, keyId: 'A'.repeat(43), nonce: 'B'.repeat(16), tag: 'A'.repeat(22), ciphertext: 'abcd' };
function fixture(overrides = {}) {
  return {
    runId: randomUUID(),
    owner: randomUUID(),
    epoch: 1,
    version: 1,
    leaseUntil: new Date(Date.now() + 15000).toISOString(),
    state: 'ready',
    stage: 0,
    total: 2,
    checkpoint: envelope,
    permit: null,
    ...overrides,
  };
}
function apiFor(replies) {
  const calls = [];
  return {
    calls,
    api: {
      async dreameLanRun(id, transition) {
        assert.equal(id, device);
        calls.push(transition);
        assert.ok(replies.length, 'unexpected coordinator write');
        return replies.shift();
      },
    },
  };
}

test('cancel review and lost acknowledgement never request a new simulated permit', async () => {
  for (const state of ['cancel_review', 'review', 'dispatching', 'cancelled']) {
    const current = fixture({ state });
    const status = apiFor([current]);
    assert.equal((await simulateDreameHandoff(status.api, device, 'status')).run.state, state);
    const step = apiFor([current]);
    await assert.rejects(simulateDreameHandoff(step.api, device, 'step'), /not ready/);
    assert.deepEqual(step.calls, [{ operation: 'read' }]);
  }
});

test('a synthetic receipt is submitted only for the exact freshly fenced stage', async () => {
  const ready = fixture();
  const permit = randomUUID();
  const dispatching = { ...ready, state: 'dispatching', version: 2, permit };
  const completeStage = { ...ready, stage: 1, version: 3 };
  const valid = apiFor([ready, dispatching, completeStage]);
  assert.equal((await simulateDreameHandoff(valid.api, device, 'step')).run.stage, 1);
  assert.equal(valid.calls[2].operation, 'settle');
  assert.equal(valid.calls[2].permit, permit);
  assert.equal(valid.calls[2].version, 2);
  assert.match(valid.calls[2].evidence, /^[a-f0-9]{64}$/);
  for (const changed of [
    { total: 3 },
    { epoch: 2 },
    { owner: randomUUID() },
    { runId: randomUUID() },
    { permit: null },
    { stage: 1 },
  ]) {
    const stale = apiFor([ready, { ...dispatching, ...changed }]);
    await assert.rejects(simulateDreameHandoff(stale.api, device, 'step'), /permit/);
    assert.equal(stale.calls.length, 2);
  }
  const lost = apiFor([ready, dispatching]);
  assert.equal((await simulateDreameHandoff(lost.api, device, 'lose-ack')).run.permit, null);
  assert.equal(lost.calls.length, 2);
});

test('a late or inconsistent settle reply does not confirm a simulated stage', async () => {
  const ready = fixture();
  const dispatching = { ...ready, state: 'dispatching', version: 2, permit: randomUUID() };
  const wrong = { ...ready, stage: 0, version: 3 };
  const request = apiFor([ready, dispatching, wrong]);
  await assert.rejects(simulateDreameHandoff(request.api, device, 'step'), /not confirmed/);
  assert.equal(request.calls.filter(call => call.operation === 'begin').length, 1);
});

test('the household project never accepts a simulated run', async () => {
  const claims = Buffer.from(JSON.stringify({ role: 'authenticated', sub: randomUUID() })).toString('base64url');
  const api = new ControlPlane({
    origin: homeSettings.cloudProject,
    home: randomUUID(),
    publishableKey: 'sb_publishable_fixture',
    accessToken: `test.${claims}.test`,
  });
  assert.throws(() => api.dreameLanRun(device, { operation: 'read' }), /unavailable on this project/);
  await assert.rejects(api.dreameLanBind(device, randomUUID(), true), /unavailable on this project/);
});

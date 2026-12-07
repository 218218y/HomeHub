import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { dispatchLightingPower } from '../../platform/cluster/lighting-dispatch.mts';

const node = randomUUID();
const device = randomUUID();
const claim = { id: randomUUID(), token: randomUUID(), power: true, vendorRef: '0x23' };

function fixture(begin = async () => ({ budgetMs: 1000 })) {
  const receipts = [];
  let writes = 0;
  const api = {
    async lightingPowerClaim(nodeId, deviceId) {
      assert.equal(nodeId, node);
      assert.equal(deviceId, device);
      return claim;
    },
    lightingPowerBegin: begin,
    async lightingPowerFinish(nodeId, permit, power) {
      assert.equal(nodeId, node);
      assert.deepEqual(permit, { id: claim.id, token: claim.token });
      receipts.push(power);
      return power === true ? 'verified' : 'unknown';
    },
  };
  return { api, receipts, writes: () => writes, target: {
    vendorRef: claim.vendorRef,
    async setPower(power, consume) {
      if (!consume()) return null;
      writes++;
      assert.equal(consume(), false);
      return power;
    },
  } };
}

test('lighting dispatch consumes its short authorization once and confirms readback', async () => {
  const { api, target, receipts, writes } = fixture();
  assert.equal(await dispatchLightingPower(api, node, device, target), 'verified');
  assert.deepEqual(receipts, [true]);
  assert.equal(writes(), 1);
  await assert.rejects(dispatchLightingPower(api, node, device, { ...target, vendorRef: '0x24' }), /dispatch claim/);
  assert.equal(writes(), 1);
});

test('lighting dispatch never sends after a lost or stale begin response', async t => {
  const lost = fixture(async () => { throw new Error('Response lost after commit'); });
  assert.equal(await dispatchLightingPower(lost.api, node, device, lost.target), 'uncertain');
  assert.equal(lost.writes(), 0);
  assert.deepEqual(lost.receipts, []);

  let wall = Date.now();
  t.mock.method(Date, 'now', () => wall);
  const stale = fixture(async () => { wall += 101; return { budgetMs: 100 }; });
  assert.equal(await dispatchLightingPower(stale.api, node, device, stale.target), 'uncertain');
  assert.equal(stale.writes(), 0);
  assert.deepEqual(stale.receipts, [null]);
});

test('lighting acknowledgment loss records uncertainty without repeating the device write', async () => {
  const { api, target, receipts, writes } = fixture();
  const unreliable = { ...target, async setPower(power, consume) {
    await target.setPower(power, consume);
    throw new Error('Readback unavailable');
  } };
  assert.equal(await dispatchLightingPower(api, node, device, unreliable), 'uncertain');
  assert.equal(writes(), 1);
  assert.deepEqual(receipts, [null]);
});

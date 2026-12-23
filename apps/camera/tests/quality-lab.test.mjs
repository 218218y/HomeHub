import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qualityPlan, qualityTarget, observationComplete } from './measure-quality.mjs';

const args = ['--runtime', 'local', '--single-reader'];
test('quality comparisons are bounded and counterbalance transport order', () => {
  const { trials } = qualityPlan([...args, '--profiles', 'hd,1']);
  assert.equal(trials.length, 8);
  assert.deepEqual(
    trials.map(t => t.options.transport),
    ['tcp', 'udp', 'tcp', 'udp', 'udp', 'tcp', 'udp', 'tcp'],
  );
  assert.throws(() => qualityPlan(['--runtime', 'local']), /exclusive/);
  assert.throws(() => qualityPlan([...args, '--seconds', '61']), /limits/);
  assert.throws(() => qualityPlan([...args, '--transports', 'tcp,tcp']), /duplicate/);
  assert.throws(() => qualityPlan([...args, '--profiles', '0,1,2,3,4,5,hd', '--rounds', '3']), /24 trials/);
});

test('quality lab selects one live-capable HLC7 without disclosing credentials', () => {
  const device = {
    direct: true,
    model: 'isa.camera.hlc7',
    lens: '0',
    did: 'd',
    host: '192.168.1.3',
    xiaomiRecord: 'opaque',
    label: 'private label',
  };
  assert.deepEqual(qualityTarget({ a: device }), {
    did: 'd',
    model: device.model,
    lens: '0',
    host: device.host,
    managed: true,
    xiaomiRecord: 'opaque',
  });
  assert.throws(() => qualityTarget({ a: device, b: device }), /exactly one/);
  assert.throws(() => qualityTarget({ a: { ...device, missing: true } }), /exactly one/);
  assert.throws(() => qualityTarget({ a: device }, 'constructor'), /exactly one/);
});

test('a full observation is not confused with an early read failure or obsolete report', () => {
  const options = { profile: 'hd', transport: 'tcp', windowMs: 2000 };
  const report = {
    reportVersion: 2,
    requestedProfile: 'hd',
    requestedTransport: 'tcp',
    requestedWindowMs: 2000,
    result: 'sampled',
    measuredMs: 2000,
    firstKeyframeMs: 5,
    videoFrames: 30,
    declaredSizes: [{ width: 2304, height: 1296 }],
  };
  assert.equal(observationComplete(report, options), true);
  for (const bad of [
    { measuredMs: 1999 },
    { result: 'reader-ended' },
    { reportVersion: 1 },
    { requestedTransport: 'udp' },
    { firstKeyframeMs: null },
    { declaredSizes: [] },
  ]) {
    assert.equal(observationComplete({ ...report, ...bad }, options), false);
  }
});

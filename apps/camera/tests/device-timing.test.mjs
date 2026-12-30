import assert from 'node:assert/strict';
import test from 'node:test';
import { addressLookupGate } from '../connection-recovery.mts';
import { motorStepGate } from '../device-request.mts';

const { signal } = new AbortController();

test('a motor step that comes too soon waits for its turn, per physical camera', async () => {
  let at = 0;
  const waits = [];
  const gate = motorStepGate({ now: () => at, wait: async left => void waits.push(left) });
  assert.equal(await gate.turn('a', signal), true);
  at = 100;
  assert.equal(await gate.turn('a', signal), true);
  assert.equal(await gate.turn('b', signal), true);
  assert.deepEqual(waits, [120], 'only the camera that moves now makes a step wait');
  at = 660;
  assert.equal(await gate.turn('a', signal), true);
  assert.deepEqual(waits, [120]);
});

test('one motor step may wait, and a refused one does not extend the interval', async () => {
  let at = 1000;
  const gate = motorStepGate({ now: () => at, wait: async () => {} });
  assert.equal(await gate.turn('a', signal), true);
  assert.equal(await gate.turn('a', signal), true);
  for (at = 1050; at < 1220; at += 50) assert.equal(await gate.turn('a', signal), false);
  at = 1220;
  assert.equal(await gate.turn('a', signal), true);
});

test('a motor step whose request ended does not reach the camera', async () => {
  const gate = motorStepGate();
  const request = new AbortController();
  assert.equal(await gate.turn('a', request.signal), true);
  const waiting = gate.turn('a', request.signal);
  request.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
});

test('a wall clock set back does not block the motor or the address lookup', async t => {
  let monotonic = 500;
  let wall = Date.parse('2026-12-16T12:00:00Z');
  t.mock.method(performance, 'now', () => monotonic);
  t.mock.method(Date, 'now', () => wall);
  const waits = [];
  const motor = motorStepGate({ wait: async left => void waits.push(left) });
  const lookup = addressLookupGate();
  assert.equal(await motor.turn('a', signal), true);
  assert.equal(lookup.reserve('a'), 0);

  wall -= 3_600_000;
  monotonic += 60_000;
  assert.equal(await motor.turn('a', signal), true);
  assert.deepEqual(waits, []);
  assert.equal(lookup.reserve('a'), 0);
});

test('a wall clock set forward does not open the motor or the address lookup early', async t => {
  let monotonic = 500;
  let wall = Date.parse('2026-12-16T12:00:00Z');
  t.mock.method(performance, 'now', () => monotonic);
  t.mock.method(Date, 'now', () => wall);
  const waits = [];
  const motor = motorStepGate({ wait: async left => void waits.push(left) });
  const lookup = addressLookupGate();
  assert.equal(await motor.turn('a', signal), true);
  assert.equal(lookup.reserve('a'), 0);

  wall += 3_600_000;
  monotonic += 100;
  assert.equal(await motor.turn('a', signal), true);
  assert.deepEqual(waits, [120]);
  assert.equal(lookup.reserve('a'), 59_900);
});

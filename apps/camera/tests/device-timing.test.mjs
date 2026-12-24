import assert from 'node:assert/strict';
import test from 'node:test';
import { addressLookupGate } from '../connection-recovery.mts';
import { motorStepGate } from '../device-request.mts';

test('motor steps are spaced per physical camera', () => {
  let at = 0;
  const gate = motorStepGate({ now: () => at });
  assert.equal(gate.reserve('a'), true);
  at = 219;
  assert.equal(gate.reserve('a'), false);
  assert.equal(gate.reserve('b'), true);
  at = 220;
  assert.equal(gate.reserve('a'), true);
});

test('a refused motor step does not extend the interval', () => {
  let at = 1000;
  const gate = motorStepGate({ now: () => at });
  assert.equal(gate.reserve('a'), true);
  for (at = 1050; at < 1220; at += 50) assert.equal(gate.reserve('a'), false);
  at = 1220;
  assert.equal(gate.reserve('a'), true);
});

test('a wall clock set back does not block the motor or the address lookup', t => {
  let monotonic = 500;
  let wall = Date.parse('2026-12-16T12:00:00Z');
  t.mock.method(performance, 'now', () => monotonic);
  t.mock.method(Date, 'now', () => wall);
  const motor = motorStepGate();
  const lookup = addressLookupGate();
  assert.equal(motor.reserve('a'), true);
  assert.equal(lookup.reserve('a'), 0);

  wall -= 3_600_000;
  monotonic += 60_000;
  assert.equal(motor.reserve('a'), true);
  assert.equal(lookup.reserve('a'), 0);
});

test('a wall clock set forward does not open the motor or the address lookup early', t => {
  let monotonic = 500;
  let wall = Date.parse('2026-12-16T12:00:00Z');
  t.mock.method(performance, 'now', () => monotonic);
  t.mock.method(Date, 'now', () => wall);
  const motor = motorStepGate();
  const lookup = addressLookupGate();
  assert.equal(motor.reserve('a'), true);
  assert.equal(lookup.reserve('a'), 0);

  wall += 3_600_000;
  monotonic += 100;
  assert.equal(motor.reserve('a'), false);
  assert.equal(lookup.reserve('a'), 59_900);
});

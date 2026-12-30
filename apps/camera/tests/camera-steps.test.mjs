import assert from 'node:assert/strict';
import test from 'node:test';
import { cameraSteps, holdDelay, mostWaiting } from '../public/camera-steps.js';

/** A camera that answers a step only when the test says so. */
function slowCamera(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const moving = [];
  let reply;
  const steps = cameraSteps(
    direction => {
      sent.push(direction);
      return new Promise(resolve => (reply = resolve));
    },
    state => moving.push(state),
  );
  const answer = async (confirmed = true) => {
    reply(confirmed);
    await new Promise(setImmediate);
  };
  const tap = direction => {
    steps.press(direction);
    steps.release();
  };
  return { ...steps, sent, moving, answer, tap };
}

test('presses that come faster than the camera answers are all steps, one at a time', async t => {
  const camera = slowCamera(t);
  for (let press = 0; press < 4; press++) camera.tap('left');
  assert.deepEqual(camera.sent, ['left']);
  for (let step = 0; step < 4; step++) await camera.answer();
  assert.deepEqual(camera.sent, ['left', 'left', 'left', 'left']);
  assert.deepEqual(camera.moving, [true, false], 'one movement, without a pause between its steps');
  camera.tap('left');
  assert.equal(camera.sent.length, 5);
});

test('a held button steps until it is released', async t => {
  const camera = slowCamera(t);
  camera.press('up');
  await camera.answer();
  assert.deepEqual(camera.sent, ['up'], 'a short press is one step');
  t.mock.timers.tick(holdDelay);
  for (let step = 0; step < 6; step++) await camera.answer();
  assert.equal(camera.sent.length, 8);
  camera.release();
  await camera.answer();
  assert.equal(camera.sent.length, 8);
  assert.equal(camera.moving.at(-1), false);
  t.mock.timers.tick(holdDelay * 3);
  assert.equal(camera.sent.length, 8);
});

test('another direction takes the place of the steps that wait, and few steps may wait', async t => {
  const camera = slowCamera(t);
  for (let press = 0; press < 20; press++) camera.tap('left');
  camera.tap('right');
  await camera.answer();
  await camera.answer();
  assert.deepEqual(camera.sent, ['left', 'right']);
  for (let press = 0; press < 20; press++) camera.tap('left');
  for (let step = 0; step < 20; step++) await camera.answer();
  assert.equal(camera.sent.length, 2 + 1 + mostWaiting);
});

test('a step that was not confirmed, and a picture that ended, end the movement', async t => {
  for (const end of [camera => camera.answer(false), async camera => (camera.stop(), await camera.answer())]) {
    const camera = slowCamera(t);
    camera.press('down');
    camera.press('down');
    t.mock.timers.tick(holdDelay);
    await end(camera);
    assert.deepEqual(camera.sent, ['down']);
    assert.deepEqual(camera.moving, [true, false]);
    t.mock.timers.reset();
  }
});

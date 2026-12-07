import assert from 'node:assert/strict';
import test from 'node:test';
import { echoPlayback } from '../public/talk-return.js';

test('the echo filter suppresses media intervals and releases on seeks and shutdown', () => {
  const video = { currentTime: 3 };
  const changes = [];
  let tick;
  const clock = { setInterval(update) { tick = update; return 1; }, clearInterval() { tick = undefined; } };
  const playback = echoPlayback(video, value => changes.push(value), clock);
  playback.suppress(4, 4.5);
  playback.suppress(4.45, 4.7);
  playback.suppress(5, 5.2);
  assert.deepEqual(changes, []);
  for (const time of [4.1, 4.6, 4.72, 5.1]) { video.currentTime = time; tick(); }
  assert.deepEqual(changes, [true, false, true]);
  playback.close();
  assert.deepEqual(changes, [true, false, true, false]);
  assert.equal(tick, undefined);
});

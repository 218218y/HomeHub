import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPlaybackActivity, playbackControlsDelay } from '../public/playback-controls.js';
import { approachView, visiblePart, wheelZoomFactor } from '../public/video-zoom.js';

function surface() {
  const root = new EventTarget();
  const classes = new Set();
  root.classList = { add: value => classes.add(value), remove: value => classes.delete(value) };
  root.active = value => classes.has(value);
  root.fire = (name, fields = {}) => root.dispatchEvent(Object.assign(new Event(name), fields));
  return root;
}

test('playback controls expire at the same interval even while the pointer is still over the picture', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = surface(),
    archive = surface();
  const lifetime = new AbortController();
  bindPlaybackActivity(live, { signal: lifetime.signal });
  bindPlaybackActivity(archive, { className: 'archive-playback-active', signal: lifetime.signal });
  for (const root of [live, archive]) root.fire('pointerenter', { clientX: 20, clientY: 20 });
  t.mock.timers.tick(playbackControlsDelay - 1);
  assert.equal(live.active('playback-active'), true);
  assert.equal(archive.active('archive-playback-active'), true);
  // A synthetic stationary pointermove must not indefinitely extend visibility.
  live.fire('pointermove', { clientX: 20, clientY: 20 });
  archive.fire('pointermove', { clientX: 20, clientY: 20 });
  t.mock.timers.tick(1);
  assert.equal(live.active('playback-active'), false);
  assert.equal(archive.active('archive-playback-active'), false);
  live.fire('wheel');
  archive.fire('pointermove', { clientX: 21, clientY: 20 });
  assert.equal(live.active('playback-active'), true);
  assert.equal(archive.active('archive-playback-active'), true);
  live.fire('pointerleave', { pointerType: 'mouse' });
  assert.equal(live.active('playback-active'), false);
  archive.fire('pointerleave', { pointerType: 'touch' });
  assert.equal(archive.active('archive-playback-active'), true);
  lifetime.abort();
  assert.equal(archive.active('archive-playback-active'), false);
  archive.fire('pointerdown');
  assert.equal(archive.active('archive-playback-active'), false);
});

test('precision touchpad pinch increases gain without changing ordinary wheel zoom', () => {
  for (const delta of [-160, -20, -3, 0, 3, 20, 160]) {
    assert.equal(wheelZoomFactor(delta), Math.exp(-delta * 0.003));
    assert.ok(Math.abs(wheelZoomFactor(delta, 0, true) * wheelZoomFactor(-delta, 0, true) - 1) < 1e-12);
  }
  assert.equal(wheelZoomFactor(-1000), wheelZoomFactor(-160));
  assert.equal(wheelZoomFactor(-3, 1), Math.exp(80 * 0.003));
  assert.ok(wheelZoomFactor(-20, 0, true) > 1.2);
  assert.ok(wheelZoomFactor(-20, 0, true) > wheelZoomFactor(-20));
});

test('only the seen part of an enlarged video is drawn, where it stands on the screen', () => {
  const surface = { width: 1000, height: 500 },
    video = { width: 2000, height: 2000 };
  const whole = visiblePart(surface, video, { scale: 1, x: 0, y: 0 });
  assert.deepEqual(whole.across, { at: 250, length: 500, source: 0, sourceLength: 2000 });
  assert.deepEqual(whole.down, { at: 0, length: 500, source: 0, sourceLength: 2000 });
  // Four times larger the video covers the width, and a quarter of its height is seen.
  const part = visiblePart(surface, video, { scale: 4, x: 0.5, y: -1.5 });
  assert.deepEqual(part.across, { at: 0, length: 1000, source: 0, sourceLength: 1000 });
  assert.deepEqual(part.down, { at: 0, length: 500, source: 1500, sourceLength: 500 });
});

test('the picture glides to its new size around the point under the pointer and arrives', () => {
  const at = 0.3; // of the surface, from its middle
  const goal = { scale: 10, x: at - at * 10, y: 0 };
  let view = { scale: 1, x: 0, y: 0 };
  let steps = 0;
  while (view.scale !== goal.scale) {
    const next = approachView(view, goal, 1000 / 60);
    assert.ok(next.scale > view.scale && next.scale <= goal.scale);
    assert.ok(Math.abs((at - next.x) / next.scale - at) < 1e-9, 'the point under the pointer does not move');
    view = next;
    steps++;
  }
  assert.deepEqual(view, goal);
  assert.ok(steps > 10 && steps < 40, `about half a second at most: ${steps} frames`);
  assert.deepEqual(approachView({ scale: 1, x: 0, y: 0 }, goal, 5000), goal, 'a page that was away arrives at once');
});

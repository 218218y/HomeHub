import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPlaybackActivity, playbackControlsDelay } from '../public/playback-controls.js';
import { wheelZoomFactor } from '../public/video-zoom.js';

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

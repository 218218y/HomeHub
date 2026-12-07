import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultCameraAudio, savedCameraAudio, validLayout } from '../public/layout-preference.js';
import { liveSound } from '../public/live-policy.js';

test('audio defaults on for old and missing layouts; only explicit false disables it', () => {
  for (const value of [undefined, null, {}, { volume: 45 }, { audioByDefault: true }, { audioByDefault: 'false' }]) {
    assert.equal(defaultCameraAudio(value), true);
  }
  assert.equal(defaultCameraAudio({ audioByDefault: false }), false);
  assert.equal(validLayout('{"audioByDefault":false}'), true);
});

test('live sound is independent per feed; talk, archive pause and browser block are temporary', () => {
  const a = { id: 'a', soundEnabled: true }, b = { id: 'b', soundEnabled: true };
  assert.equal(liveSound(a), true);
  assert.equal(liveSound(b), true);
  a.soundEnabled = false;
  assert.equal(liveSound(a), false);
  assert.equal(liveSound(b), true);
  assert.equal(liveSound(a, 'a'), true);
  assert.equal(liveSound(b, 'a'), false);
  a.talkEchoMuted = true;
  assert.equal(liveSound(a, 'a'), false);
  assert.equal(liveSound(b), true);
  a.talkEchoMuted = false;
  assert.equal(liveSound(a, 'a'), true);
  assert.equal(liveSound(a), false);
  assert.equal(liveSound(b), true);
  b.audioBlocked = true;
  assert.equal(liveSound(b), false);
  b.audioBlocked = false;
  b.archivePaused = true;
  assert.equal(liveSound(b), false);
  b.archivePaused = false;
  assert.equal(liveSound(b), true);
});

test('saved preference survives reload and missing or malformed storage defaults on', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    let raw = '{"audioByDefault":false}';
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => raw } });
    assert.equal(savedCameraAudio(), false);
    raw = '{"audioByDefault":true}';
    assert.equal(savedCameraAudio(), true);
    raw = 'invalid';
    assert.equal(savedCameraAudio(), true);
    raw = null;
    assert.equal(savedCameraAudio(), true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});

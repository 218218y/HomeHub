import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultCameraAudio,
  savedCameraAudio,
  validLayout,
  decodeCameraPreferences,
  encodeCameraPreferences,
  readCameraPreferences,
} from '../public/layout-preference.js';
import { liveSound } from '../public/live-policy.js';

test('audio defaults on for old and missing layouts; only explicit false disables it', () => {
  for (const value of [undefined, null, {}, { volume: 45 }, { audioByDefault: true }, { audioByDefault: 'false' }]) {
    assert.equal(defaultCameraAudio(value), true);
  }
  assert.equal(defaultCameraAudio({ audioByDefault: false }), false);
  assert.equal(validLayout('{"audioByDefault":false}'), true);
});

test('live sound is independent per feed; talk, archive pause and browser block are temporary', () => {
  const a = { id: 'a', soundEnabled: true },
    b = { id: 'b', soundEnabled: true };
  assert.equal(liveSound(a), true);
  assert.equal(liveSound(b), true);
  a.soundEnabled = false;
  assert.equal(liveSound(a), false);
  assert.equal(liveSound(b), true);
  assert.equal(liveSound(a, 'a'), true);
  assert.equal(liveSound(b, 'a'), false);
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

test('malformed saved-layout arrays do not prevent migration of camera preferences', () => {
  assert.equal(validLayout(JSON.stringify({ layouts: [null, { name: 'broken' }] })), false);
  assert.equal(validLayout(JSON.stringify({ layouts: [] })), true);
  assert.equal(validLayout(JSON.stringify({ layouts: [null], audioByDefault: false })), true);
});

test('camera preferences normalize one typed model and preserve versioned choices and saved layouts', () => {
  const layout = { name: 'תצוגה קודמת', columns: '3', order: ['a', 'b', 'a'], large: ['a', 'a'] };
  const raw = JSON.stringify({
    columns: '2',
    order: ['a', 'a', null, 'b'],
    large: [42, 'a'],
    selected: ['b', 'b'],
    volume: 45,
    audioByDefault: false,
    dualView: false,
    groupRooms: true,
    resumeSelection: true,
    roomOrders: { חצר: ['b', 'b', 'a'], כניסה: [null] },
    policy: 'balanced',
    engine: 'go2rtc',
    layouts: [null, layout, { ...layout, order: ['b'] }],
  });
  const prefs = decodeCameraPreferences(raw);
  assert.equal(prefs.policy, 'keep');
  assert.equal(prefs.engine, 'xiaomi');
  assert.deepEqual(prefs.order, ['a', 'b']);
  assert.deepEqual([...prefs.large], ['a']);
  assert.deepEqual([...prefs.selected], ['b']);
  assert.equal(prefs.volume, 45);
  assert.equal(prefs.audioByDefault, false);
  assert.deepEqual(prefs.layouts, [{ ...layout, order: ['a', 'b'], large: ['a'] }]);
  assert.deepEqual(prefs.roomOrders, { חצר: ['b', 'a'] });
  prefs.policy = 'balanced';
  prefs.engine = 'go2rtc';
  const stored = encodeCameraPreferences(prefs, ['b', 'a', 'b']);
  assert.deepEqual(decodeCameraPreferences(stored), { ...prefs, order: ['b', 'a'] });
  assert.equal(JSON.parse(stored).policyVersion, 1);
  assert.equal(JSON.parse(stored).enginePreferenceVersion, 1);
  assert.equal(decodeCameraPreferences('{"volume":999,"columns":"9"}').volume, 100);
  assert.equal(decodeCameraPreferences('{"volume":999,"columns":"9"}').columns, 'auto');
  assert.deepEqual(
    readCameraPreferences({
      getItem() {
        throw Error('blocked');
      },
    }),
    decodeCameraPreferences(null),
  );
});

test('camera preferences never serialize a record larger than the supported reader limit', () => {
  const prefs = decodeCameraPreferences(null);
  assert.throws(() => encodeCameraPreferences(prefs, ['a'.repeat(65536)]), RangeError);
  assert.equal(decodeCameraPreferences(encodeCameraPreferences(prefs, ['a'])).order[0], 'a');
});

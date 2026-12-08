import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveQualityPreference, liveQualityKey, bindDefaultLiveQuality } from '../public/live-quality-preference.js';

function storage(entries = []) {
  const values = new Map(entries);
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

test('legacy camera preferences survive until an explicit bulk selection', () => {
  const disk = storage([['camera-hub.quality.a', 'high'], ['camera-hub.quality.b', 'low'], ['camera-hub.quality.c', 'invalid']]);
  let preferences = createLiveQualityPreference(disk);
  assert.equal(preferences.defaultValue, 'auto');
  assert.equal(preferences.valueFor('a'), 'high');
  assert.equal(preferences.valueFor('b'), 'low');
  assert.equal(preferences.valueFor('c'), 'auto');
  preferences.setCamera('a', 'auto');
  preferences = createLiveQualityPreference(disk);
  assert.equal(preferences.valueFor('a'), 'auto');
  assert.equal(preferences.valueFor('b'), 'low');
  assert.equal(preferences.setAll('auto'), true);
  preferences = createLiveQualityPreference(disk);
  for (const id of ['a', 'b', 'c', 'new']) assert.equal(preferences.valueFor(id), 'auto');
});

test('bulk changes override every camera, including offline cameras, and permit subsequent individual exceptions', () => {
  const disk = storage();
  let preferences = createLiveQualityPreference(disk);
  for (const value of ['low', 'high', 'auto']) {
    assert.equal(preferences.setAll(value), true);
    assert.equal(preferences.defaultValue, value);
    for (const id of ['a', 'b', 'offline', 'new', '__proto__']) assert.equal(preferences.valueFor(id), value);
  }
  preferences.setAll('high');
  preferences.setCamera('offline', 'low');
  preferences.setCamera('__proto__', 'auto');
  preferences = createLiveQualityPreference(disk);
  assert.equal(preferences.valueFor('offline'), 'low');
  assert.equal(preferences.valueFor('__proto__'), 'auto');
  assert.equal(preferences.valueFor('new'), 'high');
  preferences.setCamera('offline', 'high');
  assert.deepEqual(JSON.parse(disk.getItem(liveQualityKey)).overrides, [['__proto__', 'auto']]);
  preferences.setAll('high'); // Reapplying the same default removes exceptions too.
  assert.equal(preferences.valueFor('__proto__'), 'high');
  assert.deepEqual(JSON.parse(disk.getItem(liveQualityKey)).overrides, []);
});

test('storage synchronization, invalid data and storage failure are safe', () => {
  const disk = storage([[liveQualityKey, 'corrupt']]);
  const a = createLiveQualityPreference(disk), b = createLiveQualityPreference(disk);
  assert.equal(a.defaultValue, 'auto');
  assert.equal(a.setAll('constructor'), false);
  a.setAll('low');
  assert.equal(b.sync(disk.getItem(liveQualityKey)), true);
  assert.equal(b.valueFor('new'), 'low');
  assert.equal(b.sync('bad'), false);
  assert.equal(b.valueFor('new'), 'low');
  assert.equal(b.sync(null), true);
  assert.equal(b.valueFor('new'), 'auto');
  const blocked = createLiveQualityPreference({ getItem() { throw Error(); }, setItem() { throw Error(); } });
  assert.equal(blocked.setAll('high'), false);
  assert.equal(blocked.valueFor('new'), 'high');
  assert.equal(blocked.setCamera('a', 'low'), false);
  assert.equal(blocked.valueFor('a'), 'low');
});

test('the selected default can be clicked again to apply it to every camera', () => {
  const options = ['auto', 'high', 'low'].map(value => Object.assign(new EventTarget(), { value, setAttribute(key, value) { this[key] = value; } }));
  const changes = [];
  const picker = bindDefaultLiveQuality({ querySelectorAll: () => options }, { initial: 'auto', change: value => changes.push(value) });
  options[0].dispatchEvent(new Event('click'));
  options[1].dispatchEvent(new Event('click'));
  picker.render('high');
  assert.deepEqual(changes, ['auto', 'high']);
  assert.deepEqual(options.map(option => option['aria-pressed']), ['false', 'true', 'false']);
});

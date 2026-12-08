import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShortcuts, readShortcuts, setShortcut, shortcutLimit, shortcutMode, localShortcutSettings } from '../shared/ui/home-shortcuts.js';

const packed = ids => encodeURIComponent(JSON.stringify(ids));
function browser() {
  const jar = new Map();
  globalThis.document = {
    get cookie() { return Array.from(jar, ([key, value]) => `${key}=${value}`).join('; '); },
    set cookie(value) { const [key, content] = value.split(';')[0].split('='); jar.set(key, content); },
  };
  globalThis.location = { port: '38733', hostname: '127.0.0.1', pathname: '/', search: '' };
  globalThis.window = {};
  window.parent = window;
  return jar;
}
test('preference parser rejects malformed, oversized and unsafe values', () => {
  assert.deepEqual(parseShortcuts(packed(['abc-1', 'abc-1', 'other:2'])), ['abc-1', 'other:2']);
  for (const value of [undefined, '%', packed('abc'), packed(['../api']), packed(['<script>']), packed([0]), packed(Array.from({ length: 13 }, (_, i) => 'x' + i))]) {
    assert.deepEqual(parseShortcuts(value), []);
  }
});
test('selection is isolated by port, ordered, deduplicated and removable', () => {
  browser();
  assert.equal(setShortcut(38733, 'ac1', true), true);
  assert.equal(setShortcut(38733, 'ac1', true), true);
  assert.equal(setShortcut(38733, 'ac2', true), true);
  assert.equal(setShortcut(38734, 'lamp', true), true);
  assert.deepEqual(readShortcuts(), ['ac1', 'ac2']);
  assert.deepEqual(readShortcuts(38734), ['lamp']);
  assert.equal(setShortcut(38733, 'ac1', false), true);
  assert.deepEqual(readShortcuts(), ['ac2']);
  assert.deepEqual(readShortcuts(38734), ['lamp']);
});
test('limit and storage failure are reported without overwriting existing selection', () => {
  browser();
  for (let i = 0; i < shortcutLimit; i++) assert.equal(setShortcut(38733, 'device-' + i, true), true);
  assert.equal(setShortcut(38733, 'extra', true), false);
  assert.equal(readShortcuts().length, shortcutLimit);
  assert.equal(setShortcut(0, 'bad', true), false);
  assert.equal(setShortcut(38733, 'bad/id', true), false);
  Object.defineProperty(document, 'cookie', { get() { throw Error('blocked'); }, set() { throw Error('blocked'); } });
  assert.deepEqual(readShortcuts(), []);
  assert.equal(setShortcut(38733, 'new', true), false);
});
test('compact mode is only activated by an exact embedded local selection', () => {
  browser();
  location.search = '?homeShortcut=ac1';
  assert.equal(localShortcutSettings(), true);
  assert.equal(shortcutMode(), undefined);
  window.parent = {};
  assert.equal(shortcutMode(), 'ac1');
  assert.equal(localShortcutSettings(), false);
  location.search = '?homeShortcut=ac1&homeShortcut=ac2';
  assert.equal(shortcutMode(), undefined);
  location.search = '?homeShortcut=%3Cscript%3E';
  assert.equal(shortcutMode(), undefined);
  location.search = '?homeShortcut=ac1'; location.pathname = '/apps/climate/';
  assert.equal(shortcutMode(), undefined);
  location.pathname = '/'; location.hostname = 'example.com';
  assert.equal(shortcutMode(), undefined);
  assert.equal(setShortcut(38733, 'ac1', true), false);
});

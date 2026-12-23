import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import test from 'node:test';

const source = readFileSync(new URL('../shared/ui/presentation.js', import.meta.url), 'utf8');
const ports = {
  hub: 38732,
  camera: 38737,
  climate: 38733,
  dreame: 38731,
  lighting: 38734,
  switcher: 38735,
  aircare: 38738,
};

// Model browser cookie scope (host, not port), origin-specific localStorage and
// storage/cookie events. The separate display-stability test runs real pages.
function browser() {
  const cookies = new Map(),
    storage = new Map(),
    windows = [];
  function open(
    app,
    { port = ports[app], members = Object.values(ports), dark = false, blocked = false, hash = '', seed = {} } = {},
  ) {
    if (!storage.has(port)) storage.set(port, new Map(Object.entries(seed)));
    const values = storage.get(port),
      handlers = new Map();
    const add = (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb);
      handlers.set(event, list);
    };
    const emit = (event, value) => handlers.get(event)?.forEach(cb => cb(value));
    const doc = {
      documentElement: { dataset: { presentation: app, themePorts: members.join(',') } },
      querySelector: () => null,
      addEventListener: add,
      hidden: false,
    };
    Object.defineProperty(doc, 'cookie', {
      get: () => (blocked ? '' : [...cookies].map(([k, v]) => `${k}=${v}`).join('; ')),
      set: value => {
        if (!blocked) {
          const [k, v] = value.split(';')[0].split('=');
          cookies.set(k, v);
        }
      },
    });
    const localStorage = {
      getItem: key => {
        if (blocked) throw Error('blocked');
        return values.get(key) ?? null;
      },
      setItem: (key, value) => {
        if (blocked) throw Error('blocked');
        values.set(key, value);
      },
    };
    const media = { matches: dark, addEventListener: add };
    const window = {};
    const location = { port: String(port), protocol: 'http:', hash, pathname: '/', search: '' };
    let tick;
    vm.runInNewContext(source, {
      window,
      document: doc,
      localStorage,
      location,
      history: {
        replaceState() {
          location.hash = '';
        },
      },
      crypto: webcrypto,
      matchMedia: () => media,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      addEventListener: add,
      setInterval: cb => {
        tick = cb;
      },
    });
    const result = {
      ui: window.homeHubPresentation,
      root: doc.documentElement,
      values,
      tick: () => tick(),
      emit,
      media,
      location,
    };
    windows.push(result);
    return result;
  }
  return { open, cookies, tick: () => windows.forEach(w => w.tick()) };
}

test('home broadcasts to every app and invalidates old overrides, even in closed apps', () => {
  const b = browser(),
    home = b.open('hub');
  const apps = Object.keys(ports)
    .filter(app => app !== 'hub')
    .map(app => [app, b.open(app)]);
  apps.forEach(([, page]) => page.ui.set('dark'));
  home.ui.set('light');
  b.tick();
  apps.forEach(([, page]) => assert.equal(page.ui.resolvedTheme, 'light'));
  for (const [app, page] of apps) {
    page.ui.set('dark');
    assert.equal(b.open(app).ui.resolvedTheme, 'dark');
    assert.equal(home.ui.resolvedTheme, 'light');
  }
  const old = [...b.cookies.values()][0];
  home.ui.set('light');
  b.tick(); // even a repeated explicit broadcast resets overrides
  assert.notEqual([...b.cookies.values()][0], old);
  for (const [app, page] of apps) {
    assert.equal(page.ui.resolvedTheme, 'light');
    assert.equal(b.open(app).ui.resolvedTheme, 'light');
  }
  home.ui.set('dark');
  b.tick();
  apps.forEach(([, page]) => assert.equal(page.ui.resolvedTheme, 'dark'));
});

test('climate legacy server default is accepted until a global or local choice exists', () => {
  const b = browser(),
    climate = b.open('climate');
  climate.ui.cache('dark');
  assert.equal(climate.ui.resolvedTheme, 'dark');
  const home = b.open('hub');
  home.ui.set('light');
  climate.ui.cache('dark');
  assert.equal(climate.ui.resolvedTheme, 'light'); // before cookie notification
  climate.ui.set('system');
  climate.media.matches = true;
  climate.emit('change');
  assert.equal(climate.ui.preference, 'system');
  assert.equal(climate.ui.resolvedTheme, 'dark');
  assert.equal(home.ui.resolvedTheme, 'light');
  climate.ui.cache('light');
  assert.equal(climate.ui.preference, 'system');
  home.ui.set('light');
  b.tick();
  assert.equal(climate.ui.preference, 'light');
});

test('Dreame language is independent of its theme; camera legacy handoff still works', () => {
  const b = browser(),
    dreame = b.open('dreame', { seed: { 'dreame.lang': 'en' } });
  const camera = b.open('camera', { hash: '#homehub-theme=light' });
  assert.equal(camera.ui.resolvedTheme, 'light');
  assert.equal(camera.location.hash, '');
  assert.equal(camera.values.has('camera-hub.theme'), false);
  const home = b.open('hub');
  home.ui.set('dark');
  b.tick();
  assert.equal(dreame.root.lang, 'en');
  assert.equal(dreame.root.dir, 'ltr');
  dreame.ui.set('he');
  assert.equal(dreame.ui.resolvedTheme, 'dark');
  assert.equal(dreame.root.dir, 'rtl');
  assert.equal(camera.ui.resolvedTheme, 'dark');
  assert.equal(camera.ui.explicitChoice, true);
});

test('configured installations and a shared-origin portal are isolated; blocked storage remains usable', () => {
  const b = browser(),
    home = b.open('hub'),
    dev = b.open('hub', { port: 39732, members: [39732, 39737] });
  const devCamera = b.open('camera', { port: 39737 });
  const camera = b.open('camera');
  // Every installation opens light; a choice on one is not carried to another.
  home.ui.set('dark');
  b.tick();
  assert.equal(camera.ui.resolvedTheme, 'dark');
  assert.equal(devCamera.ui.resolvedTheme, 'light');
  dev.ui.set('dark');
  b.tick();
  assert.equal(devCamera.ui.resolvedTheme, 'dark');
  home.ui.set('light');
  b.tick();
  assert.equal(devCamera.ui.resolvedTheme, 'dark');
  const portal = b.open('portal', { port: 443, members: [] }),
    remote = b.open('camera', { port: 443 });
  portal.ui.set('dark');
  b.tick();
  remote.ui.set('light');
  assert.equal(portal.ui.resolvedTheme, 'dark');
  portal.ui.set('light');
  portal.ui.set('dark');
  b.tick();
  assert.equal(remote.ui.resolvedTheme, 'dark');
  const blocked = browser().open('hub', { blocked: true });
  blocked.ui.set('dark');
  blocked.emit('focus');
  assert.equal(blocked.ui.resolvedTheme, 'dark');
  const blockedApp = browser().open('climate', { blocked: true });
  blockedApp.ui.set('dark');
  blockedApp.emit('focus');
  assert.equal(blockedApp.ui.resolvedTheme, 'dark');
});

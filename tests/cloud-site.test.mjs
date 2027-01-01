// The entry site itself: which path to the home it tries, in what order, and what it tells the person.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { connectionLink, deviceKind, isUserName } from '../platform/remote-desktop.mjs';

// Runs the exact modules of cloud-web with a fake DOM, fake timers, fake fetch and fake permissions.
// `queued` preloads probe replies per path ('ok', an HTTP status, or a reply function) for a page
// that connects by itself while it loads.
async function loadCloudSite({
  origin = 'https://homehub.example.test',
  search = '',
  stored = {},
  permissions = {},
  blocked = false,
  queued = {},
  userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  preferredOrder,
  localHome = 'http://127.0.0.1:38732/',
  gateways = {
    local: 'https://lan.example.test:38739',
    remote: 'https://remote.example.test:38739',
  },
} = {}) {
  const modules = await Promise.all(
    ['connection-paths.js', 'site.js'].map(name =>
      fs.readFile(new URL('../cloud-web/' + name, import.meta.url), 'utf8'),
    ),
  );
  // One script in place of the modules: what they import from each other is already in its scope.
  const code = modules
    .map(module => module.replace(/^import (?:\{[^}]*\}) from '[^']*';$/gm, '').replace(/^export /gm, ''))
    .join('\n');
  const timers = new Map();
  let nextTimer = 0;
  const calls = [];
  const replies = { local: [], remote: [] };
  const phases = [];
  const element = (id, hidden = false) => ({
    id,
    hidden,
    disabled: id === 'connect',
    textContent: '',
    attributes: {},
    listeners: {},
    children: [],
    dataset: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      if (name === 'data-phase') phases.push(String(value));
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
    focus() {
      env.document.activeElement = this;
    },
    contains: () => false,
    replaceChildren(...items) {
      this.children = items;
    },
    append(...items) {
      this.children.push(...items);
    },
    click() {
      return this.listeners.click?.();
    },
  });
  const placeholderFrom = () => ({
    hidden: true,
    replaceWith(next) {
      assert.equal(elements.gateway, this);
      elements.gateway = next;
    },
  });
  const frameFrom = () => ({
    ...placeholderFrom(),
    contentWindow: {},
    cloneNode() {
      return frameFrom();
    },
    setAttribute(name, value) {
      this[name] = value;
    },
    replaceWith(next) {
      assert.equal(elements.gateway, this);
      elements.gateway = next;
    },
    focus() {
      this.focused = true;
    },
  });
  const ids = [
    'homehub-shell',
    'connect',
    'connection-header',
    'direct',
    'welcome',
    'status',
    'starting-text',
    'starting-cancel',
    'diagnostics',
    'diagnostic-list',
    'local-home',
    'local-home-link',
    'tailscale-help',
    'open-tailscale',
    'try-other',
    'path-badge',
    'path-label',
    'path-note',
    'path-menu',
    'menu-switch',
    'menu-reconnect',
    'menu-direct',
    'via-auto',
    'via-remote-first',
    'via-local-first',
    'via-local',
    'via-remote',
    'via-note',
    'lost-banner',
    'lost-text',
    'lost-reconnect',
    'lost-switch',
  ];
  const initiallyHidden = [
    'direct',
    'diagnostics',
    'local-home',
    'tailscale-help',
    'try-other',
    'path-badge',
    'path-note',
    'path-menu',
    'via-note',
    'lost-banner',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, element(id, initiallyHidden.includes(id))]));
  elements['homehub-shell'].attributes['data-phase'] = 'starting';
  elements.gateway = placeholderFrom();
  elements['gateway-template'] = { content: { firstElementChild: frameFrom() } };
  const storage = new Map(Object.entries(stored));
  const refuse = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  const window = {
    listeners: {},
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
  };
  const env = {
    elements,
    location: { origin, search },
    userActivation: { isActive: true },
    calls,
    replies,
    storage,
    window,
    timers,
    phases,
    document: {
      activeElement: null,
      visibilityState: 'visible',
      listeners: {},
      querySelector: selector => elements[selector.slice(1)],
      createElement: tag => (tag === 'div' ? placeholderFrom() : element(tag)),
      addEventListener(name, fn) {
        this.listeners[name] = fn;
      },
    },
    /** Run the pending timers of one delay, as if that much time passed. */
    async fire(delay) {
      for (const [id, timer] of [...timers])
        if (timer.delay === delay) {
          timers.delete(id);
          timer.fn();
        }
      await env.settle();
    },
    delays: () => [...timers.values()].map(timer => timer.delay).sort((a, b) => a - b),
    async settle() {
      for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    },
    ready(path, data = { type: 'homehub:gateway-ready', version: 1, path }) {
      window.listeners.message({ origin: gateways[path], source: elements.gateway.contentWindow, data });
    },
    phase: () => elements['homehub-shell'].getAttribute('data-phase'),
    memory: () => JSON.parse(storage.get('homehub.paths') ?? 'null'),
    probes: () => calls.map(call => Object.keys(gateways).find(key => call.url === gateways[key] + '/homehub-probe')),
    /** A probe reply that waits for the test, and rejects like fetch when its request is aborted. */
    pending() {
      const control = {};
      control.reply = options =>
        new Promise((resolve, reject) => {
          control.resolve = resolve;
          control.reject = reject;
          options.signal.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        });
      return control;
    },
  };
  const answer = path => ({ status: 200, ok: true, json: async () => ({ homehub: 1, path }) });
  env.answer = answer;
  for (const [path, list] of Object.entries(queued)) {
    for (const item of list)
      replies[path].push(
        typeof item === 'function'
          ? item
          : item === 'ok'
            ? async () => answer(path)
            : async () => ({ status: item, ok: false, json: async () => ({}) }),
      );
  }
  runInNewContext(code, {
    cloudOrigin: 'https://homehub.example.test',
    gateways: Object.freeze(gateways),
    localHome,
    preferredOrder: Object.freeze(preferredOrder ?? ['local', 'remote'].filter(path => gateways[path])),
    location: env.location,
    connectionLink,
    deviceKind,
    isUserName,
    document: env.document,
    window,
    URL,
    URLSearchParams,
    AbortController,
    localStorage: blocked
      ? { getItem: refuse, setItem: refuse, removeItem: refuse }
      : {
          getItem: key => storage.get(key) ?? null,
          setItem: (key, value) => storage.set(key, String(value)),
          removeItem: key => storage.delete(key),
        },
    navigator: {
      userAgent,
      userActivation: env.userActivation,
      permissions: {
        query: async ({ name }) => {
          if (!(name in permissions)) throw new TypeError('unknown permission');
          await env.permissionGate?.promise;
          return { state: permissions[name] };
        },
      },
    },
    fetch: (url, options) => {
      calls.push({ url, options });
      const path = Object.keys(gateways).find(key => url === gateways[key] + '/homehub-probe');
      const reply = replies[path]?.shift();
      return reply ? reply(options) : Promise.reject(new TypeError('Failed to fetch'));
    },
    setTimeout: (fn, delay) => {
      timers.set(++nextTimer, { fn, delay });
      return nextTimer;
    },
    clearTimeout: id => {
      timers.delete(id);
    },
  });
  await env.settle();
  return env;
}

test('Cloud site probes both gateways together in the site order and frames only the gateway that answered', async () => {
  const site = await loadCloudSite();
  const { elements, calls, replies } = site;
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  assert.deepEqual(site.phases, ['landing'], 'a first visit shows the welcome as soon as the script runs');
  assert.equal(elements.connect.disabled, false);
  assert.equal(elements.direct.href, local + '/');
  assert.equal(elements['via-auto'].textContent, 'אוטומטי (מקומי קודם)');
  assert.equal(calls.length, 0, 'nothing is requested before a click on a first visit');
  replies.remote.push(async () => site.answer('remote'));
  elements.connect.click();
  await site.settle();
  assert.deepEqual(
    calls.map(call => call.url),
    [local + '/homehub-probe', remote + '/homehub-probe'],
  );
  for (const { options } of calls)
    assert.deepEqual(
      [options.credentials, options.mode, options.cache, options.redirect],
      ['omit', 'cors', 'no-store', 'error'],
    );
  const frame = elements.gateway;
  assert.equal(frame.src, remote + '/');
  assert.ok(frame.allow.split('; ').includes('microphone ' + remote));
  assert.ok(frame.allow.split('; ').includes('clipboard-write ' + remote));
  assert.ok(!frame.allow.includes(local));
  assert.equal(frame.hidden, true);
  // Only the framed gateway, from its own window, on its own path, may report readiness.
  site.window.listeners.message({
    origin: local,
    source: frame.contentWindow,
    data: { type: 'homehub:gateway-ready', version: 1, path: 'remote' },
  });
  site.window.listeners.message({
    origin: remote,
    source: {},
    data: { type: 'homehub:gateway-ready', version: 1, path: 'remote' },
  });
  site.ready('remote', { type: 'homehub:gateway-ready', version: 1, path: 'local' });
  site.ready('remote', { type: 'homehub:gateway-ready', version: 2, path: 'remote' });
  assert.equal(elements.welcome.hidden, false);
  site.ready('remote');
  assert.equal(site.phase(), 'connected');
  assert.equal(elements.welcome.hidden, true);
  assert.equal(elements['connection-header'].hidden, true);
  assert.equal(frame.hidden, false);
  assert.equal(elements['path-badge'].hidden, false);
  assert.equal(elements['path-label'].textContent, 'מרחוק');
  assert.equal(elements['path-badge'].getAttribute('data-path'), 'remote');
  // Each path's last result is kept for this browser; only a path that connected has okAt.
  const memory = site.memory();
  assert.equal(memory.local.result, 'network');
  assert.equal(memory.local.okAt, undefined);
  assert.equal(memory.remote.result, 'ok');
  assert.equal(typeof memory.remote.okAt, 'number');
  assert.equal(elements['menu-direct'].href, remote + '/');
  assert.equal(elements['menu-switch'].hidden, false);
  assert.equal(elements['menu-switch'].textContent, 'מעבר לחיבור המקומי');
  assert.equal(elements['lost-switch'].textContent, 'מעבר לחיבור המקומי');
  await site.fire(4000);
  assert.equal(elements['path-badge'].getAttribute('data-collapsed'), '');
  // Two missed checks in a row are reported; the frame stays and nothing switches by itself.
  await site.fire(30000);
  assert.equal(elements['lost-banner'].hidden, true);
  await site.fire(30000);
  assert.equal(elements['lost-banner'].hidden, false);
  assert.match(elements['lost-text'].textContent, /החיבור מרחוק/);
  assert.equal(elements.gateway, frame);
  assert.equal(calls.filter(call => call.url.startsWith(local)).length, 1);
  replies.remote.push(async () => site.answer('remote'));
  await site.fire(30000);
  assert.equal(elements['lost-banner'].hidden, true);
  // An explicit switch opens a fresh frame on the other path and becomes this device's choice,
  // as "that path first", so the other one remains a fallback on later visits.
  replies.local.push(async () => site.answer('local'));
  elements['path-badge'].click();
  assert.equal(elements['path-menu'].hidden, false);
  elements['menu-switch'].click();
  await site.settle();
  assert.equal(site.storage.get('homehub.via'), 'local-first');
  assert.equal(elements['via-local-first'].getAttribute('aria-checked'), 'true');
  assert.equal(elements['path-note'].hidden, false);
  assert.equal(elements['path-note'].textContent, 'נשמר למכשיר זה: מקומי קודם');
  assert.notEqual(elements.gateway, frame);
  assert.equal(elements.gateway.src, local + '/');
  assert.equal(elements['path-menu'].hidden, true);
  assert.deepEqual(site.probes().slice(-1), ['local'], 'a switch connects to the chosen path only');
  site.ready('local');
  assert.equal(elements['path-label'].textContent, 'מקומי');
  assert.equal(typeof site.memory().local.okAt, 'number');
  await site.fire(4000);
  assert.equal(elements['path-note'].hidden, true);
});

test('Cloud site prefers the configured order and waits only briefly for the preferred path', async () => {
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const remoteFirst = { preferredOrder: ['remote', 'local'] };
  // The preferred path answers after the other one, within the grace period: it is used.
  let site = await loadCloudSite(remoteFirst);
  assert.equal(site.elements['via-auto'].textContent, 'אוטומטי (מרחוק קודם)');
  assert.equal(site.elements.direct.href, remote + '/');
  const slow = site.pending();
  site.replies.remote.push(slow.reply);
  site.replies.local.push(async () => site.answer('local'));
  site.elements.connect.click();
  await site.settle();
  assert.deepEqual(site.probes(), ['remote', 'local'], 'both probes go out together, the preferred first');
  assert.equal(site.elements.gateway.src, undefined, 'the other path waits for the preferred one');
  assert.deepEqual(site.delays(), [1500, 6000]);
  slow.resolve(site.answer('remote'));
  await site.settle();
  assert.equal(site.elements.gateway.src, remote + '/');
  assert.deepEqual(site.delays(), [25000], 'the grace period ends with the choice');
  // The preferred path is silent for the grace period: the other path is used, and the
  // cancelled probe leaves no result behind.
  site = await loadCloudSite(remoteFirst);
  const silent = site.pending();
  site.replies.remote.push(silent.reply);
  site.replies.local.push(async () => site.answer('local'));
  site.elements.connect.click();
  await site.settle();
  await site.fire(1500);
  assert.equal(site.elements.gateway.src, local + '/');
  assert.equal(site.memory().remote, undefined);
  assert.equal(site.memory().local.result, 'ok');
  // The preferred path fails: the other one is used at once, without waiting.
  site = await loadCloudSite(remoteFirst);
  site.replies.local.push(async () => site.answer('local'));
  site.elements.connect.click();
  await site.settle();
  assert.equal(site.elements.gateway.src, local + '/');
  assert.ok(!site.delays().includes(1500));
  // A choice saved on this device comes before the site's order.
  site = await loadCloudSite({ ...remoteFirst, stored: { 'homehub.via': 'local-first' } });
  assert.equal(site.elements['via-local-first'].getAttribute('aria-checked'), 'true');
  site.elements.connect.click();
  await site.settle();
  assert.deepEqual(site.probes(), ['local', 'remote']);
});

test('Cloud site explains each failed path, waits for a permission prompt and falls back only on the first connection', async () => {
  const site = await loadCloudSite({ permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' } });
  const { elements, replies } = site;
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const prompt = site.pending();
  replies.local.push(prompt.reply);
  replies.remote.push(async () => ({ status: 403, ok: false, json: async () => ({}) }));
  elements.connect.click();
  await site.settle();
  // A pending permission prompt is not cut short by the normal 1.5 second probe limit.
  assert.ok(site.delays().includes(60000));
  assert.ok(!site.delays().includes(1500));
  assert.match(elements.status.textContent, /אשרו/);
  prompt.reject(new TypeError('Failed to fetch'));
  await site.settle();
  assert.equal(elements.gateway.src, undefined);
  assert.equal(elements.diagnostics.hidden, false);
  const advice = elements['diagnostic-list'].children.map(item => item.textContent);
  assert.equal(advice.length, 2);
  assert.match(advice[0], /^החיבור המקומי: .*HomeHub/);
  assert.match(advice[1], /^החיבור מרחוק: .*המורשים/);
  assert.deepEqual(
    elements['diagnostic-list'].children.map(item => item.children[0].href),
    [local + '/', remote + '/'],
  );
  assert.equal(elements['try-other'].hidden, true, 'both paths were tried');
  // On Windows the failure screen also offers this computer's own HomeHub, as a plain link.
  assert.equal(elements['local-home'].hidden, false);
  assert.equal(elements['local-home-link'].href, 'http://127.0.0.1:38732/');
  assert.equal(elements.connect.textContent, 'התחברות לבית');
  assert.equal(site.memory().remote.result, 'refused');
  // The first connection of a visit continues to the other path when the chosen frame never
  // becomes ready. A permission question on screen is awaited even after the other path answered.
  replies.local.push(async () => site.answer('local'));
  replies.remote.push(
    async () => site.answer('remote'),
    async () => site.answer('remote'),
  );
  elements.connect.click();
  await site.settle();
  assert.equal(elements.diagnostics.hidden, true);
  assert.equal(elements.gateway.src, local + '/');
  const stale = elements.gateway;
  await site.fire(25000);
  assert.equal(elements.gateway.src, remote + '/');
  site.window.listeners.message({
    origin: local,
    source: stale.contentWindow,
    data: { type: 'homehub:gateway-ready', version: 1, path: 'local' },
  });
  assert.equal(elements.welcome.hidden, false);
  site.ready('remote', { type: 'homehub:gateway-ready', version: 1 });
  assert.equal(elements.welcome.hidden, false, 'a page that does not name its path is not taken for the gateway');
  site.ready('remote');
  assert.equal(elements.welcome.hidden, true);
  // After a connection was established, a reconnection stays on the path asked for.
  replies.remote.push(async () => site.answer('remote'));
  elements['lost-reconnect'].click();
  await site.settle();
  assert.equal(elements.gateway.src, remote + '/');
  await site.fire(25000);
  assert.equal(elements.gateway.src, undefined);
  assert.match(elements['diagnostic-list'].children[0].textContent, /לא נטען בזמן/);
  assert.equal(site.memory().remote.result, 'notReady');
  // Cancelling a pending attempt removes its frame and its late answer.
  const late = site.pending();
  replies.local.push(late.reply);
  elements.connect.click();
  await site.settle();
  elements.connect.click();
  late.resolve(site.answer('local'));
  await site.settle();
  assert.equal(elements.gateway.src, undefined);
  assert.match(elements.status.textContent, /בוטל/);
});

test('Cloud site connects by itself along every path that needs no prompt and remembers refusals for a day', async () => {
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const hour = 3600000;
  // A tablet: the local name does not exist there, so its permission stays 'prompt'. The remote
  // path that connected before is used without a click, and the welcome is never shown.
  const tablet = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'remote' },
    queued: { remote: ['ok'] },
    permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' },
  });
  assert.deepEqual(tablet.probes(), ['remote']);
  assert.deepEqual(tablet.phases, ['connecting']);
  assert.equal(tablet.elements.gateway.src, remote + '/');
  assert.equal(tablet.elements['starting-text'].textContent, 'פותח את החיבור מרחוק…');
  tablet.ready('remote');
  assert.deepEqual(tablet.phases, ['connecting', 'connected']);
  // Without these permission names, a path that never connected and could not be reached is skipped.
  const remembered = await loadCloudSite({
    queued: { remote: ['ok'] },
    stored: {
      'homehub.paths': JSON.stringify({
        local: { result: 'network', at: Date.now() - hour },
        remote: { result: 'ok', at: Date.now() - hour, okAt: Date.now() - hour },
      }),
    },
  });
  assert.deepEqual(remembered.probes(), ['remote']);
  // The home computer is refused by its own remote gateway; for a day only the local path is tried.
  const home = { preferredOrder: ['remote', 'local'], queued: { remote: [403], local: ['ok'] } };
  const refused = at => ({
    'homehub.connectedOnce': 'local',
    'homehub.paths': JSON.stringify({ remote: { result: 'refused', at } }),
  });
  const today = await loadCloudSite({ ...home, stored: refused(Date.now() - hour) });
  assert.deepEqual(today.probes(), ['local']);
  assert.equal(today.elements.gateway.src, local + '/');
  const tomorrow = await loadCloudSite({ ...home, stored: refused(Date.now() - 25 * hour) });
  assert.deepEqual(tomorrow.probes(), ['remote', 'local']);
  assert.equal(tomorrow.elements.gateway.src, local + '/', 'a refusal does not wait for the grace period');
  assert.ok(tomorrow.memory().remote.at > Date.now() - hour, 'the refusal is remembered again');
  // A blocked path is still tried, so a failed connection explains it.
  const denied = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'local' },
    permissions: { 'loopback-network': 'denied', 'local-network': 'granted' },
  });
  assert.deepEqual(denied.probes(), ['local', 'remote']);
  assert.deepEqual(denied.phases, ['connecting', 'landing']);
  assert.match(denied.elements.status.textContent, /החיבור האוטומטי לא הצליח/);
  assert.match(denied.elements['diagnostic-list'].children[0].textContent, /חוסם גישה לרשת המקומית/);
  // Nothing left to try without a prompt: the welcome waits for a click.
  const prompts = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'local' },
    permissions: { 'loopback-network': 'prompt', 'local-network': 'prompt' },
  });
  assert.equal(prompts.calls.length, 0);
  assert.deepEqual(prompts.phases, ['landing']);
  const granted = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'remote' },
    permissions: { 'loopback-network': 'granted', 'local-network': 'granted' },
  });
  assert.deepEqual(granted.probes(), ['local', 'remote']);
  const unsupported = await loadCloudSite({ stored: { 'homehub.connectedOnce': 'local' } });
  assert.equal(
    unsupported.calls[0]?.url,
    local + '/homehub-probe',
    'a browser without these permissions never prompts',
  );
  // The opening screen can be cancelled; the welcome then waits for a click.
  const pending = await loadCloudSite({
    stored: { 'homehub.connectedOnce': 'local' },
    queued: {
      local: [
        options =>
          new Promise((_resolve, reject) =>
            options.signal.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            ),
          ),
      ],
    },
  });
  assert.equal(pending.phase(), 'connecting');
  pending.elements['starting-cancel'].click();
  await pending.settle();
  assert.equal(pending.phase(), 'landing');
  assert.match(pending.elements.status.textContent, /בוטל/);
  assert.equal(pending.elements.diagnostics.hidden, true);
});

test('Cloud site honors a fixed path, keeps choices for the visit without storage and offers the other path once', async () => {
  const local = 'https://lan.example.test:38739',
    remote = 'https://remote.example.test:38739';
  const fixed = await loadCloudSite({ stored: { 'homehub.via': 'remote' } });
  assert.equal(fixed.elements.direct.href, remote + '/');
  assert.equal(fixed.elements['via-remote'].getAttribute('aria-checked'), 'true');
  fixed.elements.connect.click();
  await fixed.settle();
  assert.deepEqual(fixed.probes(), ['remote']);
  // "Always" means no fallback; the failure screen offers the other path for this attempt only.
  assert.equal(fixed.elements['try-other'].hidden, false);
  assert.equal(fixed.elements['try-other'].textContent, 'ניסיון חד־פעמי דרך החיבור המקומי');
  fixed.replies.local.push(async () => fixed.answer('local'));
  fixed.elements['try-other'].click();
  await fixed.settle();
  assert.equal(fixed.elements.gateway.src, local + '/');
  assert.equal(fixed.storage.get('homehub.via'), 'remote');
  const visit = await loadCloudSite({ search: '?via=remote-first' });
  assert.equal(visit.elements['via-remote-first'].getAttribute('aria-checked'), 'true');
  visit.elements.connect.click();
  await visit.settle();
  assert.deepEqual(visit.probes(), ['remote', 'local']);
  assert.equal(visit.storage.get('homehub.via'), undefined, '?via applies to this visit only');
  visit.elements['via-local'].click();
  assert.equal(visit.storage.get('homehub.via'), 'local');
  assert.equal(visit.elements['via-local'].getAttribute('aria-checked'), 'true');
  assert.equal(visit.elements['path-note'].textContent, 'נשמר למכשיר זה');
  assert.equal(visit.elements['via-note'].hidden, true);
  // Blocked storage (private browsing): a choice lasts for this visit, and the menu says so.
  const unsaved = await loadCloudSite({ blocked: true });
  assert.deepEqual(unsaved.phases, ['landing']);
  assert.equal(unsaved.elements['via-note'].hidden, false);
  unsaved.elements['via-remote'].click();
  assert.equal(unsaved.elements['via-remote'].getAttribute('aria-checked'), 'true');
  assert.equal(unsaved.elements['path-note'].textContent, 'הבחירה תחול עד סגירת הדף');
  assert.equal(unsaved.elements.direct.href, remote + '/');
  unsaved.elements.connect.click();
  await unsaved.settle();
  assert.deepEqual(unsaved.probes(), ['remote']);
  // A phone or tablet is not offered this computer's local HomeHub.
  const phone = await loadCloudSite({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Tablet) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  });
  phone.elements.connect.click();
  await phone.settle();
  assert.equal(phone.elements.diagnostics.hidden, false);
  assert.equal(phone.elements['local-home'].hidden, true);
  const single = await loadCloudSite({ gateways: { local: 'https://lan.example.test:38739' } });
  for (const via of ['via-remote', 'via-remote-first', 'via-local-first'])
    assert.equal(single.elements[via].hidden, true);
  const foreign = await loadCloudSite({ origin: 'https://other.example.test' });
  assert.equal(foreign.elements.connect.disabled, true);
  assert.deepEqual(foreign.phases, ['landing']);
  foreign.elements.connect.click();
  assert.equal(foreign.calls.length, 0);
});

test('Cloud site opens the screen of the home computer only on a click in the connected page', async () => {
  const userAgent = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36';
  const ask = { type: 'homehub:remote-desktop', version: 1 };
  const gateways = {
    local: 'https://home-lan.example.test:38739',
    remote: 'https://home-remote.example.test:38739',
  };
  for (const path of ['remote', 'local']) {
    const site = await loadCloudSite({ userAgent, gateways, queued: { [path]: ['ok'] } });
    site.elements.connect.click();
    await site.settle();
    site.ready(path, ask);
    assert.equal(site.location.href, undefined, 'the page is not connected yet');
    site.ready(path);
    // The home page is loaded again on the way back from an application.
    site.ready(path);
    const { contentWindow } = site.elements.gateway;
    site.window.listeners.message({ origin: 'https://evil.example', source: contentWindow, data: ask });
    site.window.listeners.message({ origin: gateways[path], source: {}, data: ask });
    site.ready(path, { ...ask, version: 2 });
    site.userActivation.isActive = false;
    site.ready(path, ask);
    assert.equal(site.location.href, undefined);
    site.userActivation.isActive = true;
    site.ready(path, { ...ask, name: 'evil.example' });
    assert.equal(site.location.href, connectionLink('home-remote.example.test', 'android'));
    site.ready(path, { ...ask, user: 'home' });
    assert.equal(site.location.href, connectionLink('home-remote.example.test', 'android', 'home'));
    site.ready(path, { ...ask, user: 'a&full address=s:evil.example' });
    assert.equal(site.location.href, connectionLink('home-remote.example.test', 'android'));
    assert.equal(site.phase(), 'connected');
  }
  // Without a remote path the site does not know the home computer.
  const single = await loadCloudSite({ userAgent, gateways: { local: gateways.local }, queued: { local: ['ok'] } });
  single.elements.connect.click();
  await single.settle();
  single.ready('local');
  single.ready('local', ask);
  assert.equal(single.location.href, undefined);
});

test('Cloud site waits for a home that answered before and connects by itself once it does', async () => {
  const android = {
    stored: { 'homehub.connectedOnce': 'remote' },
    permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' },
    userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36',
  };
  // The tablet has just started: the page is open before Tailscale is connected.
  const tablet = await loadCloudSite(android);
  assert.deepEqual(tablet.phases, ['connecting', 'landing']);
  assert.match(tablet.elements.status.textContent, /הדף ממשיך לבדוק/);
  assert.equal(tablet.elements['tailscale-help'].hidden, false);
  assert.match(tablet.elements['open-tailscale'].href, /^intent:.*package=com\.tailscale\.ipn;/);
  await tablet.fire(5000);
  assert.deepEqual(tablet.probes(), ['remote', 'remote'], 'the local path would open a prompt');
  assert.equal(tablet.phase(), 'landing', 'a quiet check does not flicker');
  // Tailscale is opened over the page: nothing is asked while hidden, and at once on the way back.
  tablet.document.visibilityState = 'hidden';
  await tablet.fire(5000);
  assert.equal(tablet.calls.length, 2);
  tablet.document.visibilityState = 'visible';
  tablet.replies.remote.push(
    async () => tablet.answer('remote'),
    async () => tablet.answer('remote'),
  );
  tablet.document.listeners.visibilitychange();
  await tablet.settle();
  assert.equal(tablet.elements.gateway.src, 'https://remote.example.test:38739/');
  tablet.ready('remote');
  assert.equal(tablet.phase(), 'connected');
  const asked = tablet.calls.length;
  await tablet.fire(5000);
  tablet.document.listeners.visibilitychange();
  tablet.window.listeners.online();
  await tablet.settle();
  assert.equal(tablet.calls.length, asked, 'nothing keeps asking after the connection');
  // It asks more rarely after about two minutes, and never forgets to.
  const away = await loadCloudSite(android);
  for (let look = 0; look < 24; look++) await away.fire(5000);
  assert.equal(away.calls.length, 25);
  assert.deepEqual(away.delays(), [30000]);
  away.window.listeners.online();
  await away.settle();
  assert.equal(away.calls.length, 26);
  assert.deepEqual(away.delays(), [30000]);
  // A cancelled attempt, a refused device and a browser that never connected are left alone.
  const cancelled = await loadCloudSite(android);
  cancelled.replies.remote.push(cancelled.pending().reply);
  cancelled.elements.connect.click();
  await cancelled.settle();
  cancelled.elements.connect.click();
  await cancelled.settle();
  assert.deepEqual(cancelled.delays(), []);
  const refused = await loadCloudSite({ ...android, queued: { remote: [403] } });
  assert.deepEqual(refused.delays(), []);
  assert.equal(refused.elements['tailscale-help'].hidden, true);
  const first = await loadCloudSite({ ...android, stored: {} });
  first.elements.connect.click();
  await first.settle();
  assert.deepEqual(first.delays(), []);
  // A question that nobody waits for any more is withdrawn: by a click, and when the page is left.
  const left = await loadCloudSite(android);
  const withdrawn = [];
  const ask = async start => {
    const question = left.pending();
    left.replies.remote.push(question.reply);
    await start();
    withdrawn.push(left.calls.at(-1).options.signal);
    assert.equal(withdrawn.at(-1).aborted, false);
  };
  await ask(() => left.fire(5000));
  left.window.listeners.pagehide({ persisted: true });
  await left.settle();
  assert.equal(withdrawn[0].aborted, true);
  assert.deepEqual(left.delays(), [], 'a page that was left asks nothing');
  await ask(async () => {
    left.window.listeners.pageshow({ persisted: true });
    left.document.listeners.visibilitychange();
    await left.settle();
  });
  assert.equal(left.calls.length, 3, 'a page that is shown again asks once');
  left.replies.remote.push(left.pending().reply);
  left.elements.connect.click();
  await left.settle();
  assert.equal(withdrawn[1].aborted, true);
  assert.deepEqual(left.probes().slice(3).sort(), ['local', 'remote'], 'a click asks along both paths');
  assert.deepEqual(left.delays(), [6000], 'only the attempt of the click is under way');
  // A permission answer that arrives after the page stopped waiting starts no question.
  const slow = await loadCloudSite(android);
  slow.permissionGate = Promise.withResolvers();
  await slow.fire(5000);
  slow.window.listeners.pagehide({ persisted: true });
  slow.permissionGate.resolve();
  await slow.settle();
  assert.equal(slow.calls.length, 1);
  // Other systems have no such application to open, and still wait.
  const computer = await loadCloudSite({ ...android, userAgent: undefined });
  assert.equal(computer.elements['tailscale-help'].hidden, true);
  assert.deepEqual(computer.delays(), [5000]);
});

test('Only the active gateway shares presentation keys, merging changes from older tabs', async () => {
  for (const blocked of [false, true]) {
    const site = await loadCloudSite({ blocked });
    site.replies.remote.push(async () => site.answer('remote'));
    site.elements.connect.click();
    await site.settle();
    const frame = site.elements.gateway.contentWindow;
    let reply;
    frame.postMessage = (data, origin) => {
      assert.equal(origin, 'https://remote.example.test:38739');
      reply = new Map(data.entries);
    };
    const send = body => site.ready('remote', { type: 'homehub:browser-preferences', version: 1, ...body });
    const key = 'camera-hub.layout.v1';
    const base = JSON.stringify({ volume: 55, audioByDefault: true });
    send({
      request: 'first',
      entries: [
        [key, base],
        ['homehub.paths', 'private'],
        ['lighting.transition-ms.v1', '80000'],
      ],
    });
    assert.equal(reply.size, blocked ? 0 : 1);
    send({ changes: [[key, base, JSON.stringify({ volume: 33, audioByDefault: true })]] });
    send({ changes: [[key, base, JSON.stringify({ volume: 55, audioByDefault: false })]] });
    send({ request: 'again', entries: [[key, base]] });
    if (blocked) assert.equal(reply.size, 0);
    else assert.deepEqual(JSON.parse(reply.get(key)), { volume: 33, audioByDefault: false });
    reply = null;
    site.ready('local', { type: 'homehub:browser-preferences', version: 1, request: 'stale', entries: [] });
    assert.equal(reply, null);
  }
});

// The sign-in page of the gateway: one state of the session, whatever arrives late.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { homeSettings } from '../platform/home-settings.mts';

test('A refused login says whose key is needed and how to make another', async () => {
  const { portalPage } = await import('../platform/gateway-page.mts');
  for (const [scope, computer] of [
    ['this-pc', 'מחשב זה'],
    ['tailnet', 'מחשב הבית'],
    [undefined, 'מחשב הבית'],
  ]) {
    const page = portalPage(undefined, undefined, scope);
    assert.match(page, new RegExp('<div id="login-help" hidden><p>[^<]*המפתח של ' + computer));
    assert.match(page, /lan-account set household control all/);
    // The sign of a problem and the daily tools are at the top; the exit and the management are at the end of the page.
    const top = /<div class="home-tools">(.*?)<\/div>/.exec(page)[1];
    assert.deepEqual(
      [...top.matchAll(/ id="([^"]+)"/g)].map(match => match[1]),
      ['home-problems', 'remote-desktop', 'theme'],
    );
    const end = /<footer class="home-foot">(.*?)<\/footer><\/main>/.exec(page)[1];
    assert.deepEqual(
      [...end.matchAll(/ id="([^"]+)"/g)].map(match => match[1]),
      ['logout', 'manage'],
    );
    assert.match(page, /<a id="manage"[^>]* aria-label="ניהול מערכת"[^>]* hidden>/);
    assert.match(page, /<button id="remote-desktop"[^>]* aria-label="שליטה מרחוק במחשב הבית"[^>]* hidden>/);
    assert.ok(page.includes('<meta name="homehub-home-computer" content="' + homeSettings.homeComputer + '">'));
  }
  const views = [];
  let code = 401;
  const session = createPortalSession({
    read: async () => null,
    mutate: async () => code,
    render: view => views.push(view),
  });
  await session.resume();
  await session.action('login', {});
  assert.equal(views.at(-1).refused, true);
  assert.match(views.at(-1).message, /מפתח הגישה/);
  code = 429;
  await session.action('login', {});
  assert.equal(views.at(-1).refused, false);
});

// The portal controller is the exact module served by the Gateway; these tests
// do not depend on Chromium, real credentials, or a wall-clock race.
const { readJson } = await import('../shared/ui/bounded-json.js');

const { createPortalSession, decodePortalStatus } = await import('../platform/portal-session.mjs');

const validPortalStatus = () => ({
  apiVersion: 1,
  role: 'control',
  manage: false,
  remoteDesktop: false,
  apps: [
    { id: 'camera', label: 'Camera', status: 'ready', available: true, url: '/apps/camera/cameras/' },
    { id: 'lighting', label: 'Lighting', status: 'degraded', available: false, url: '/apps/lighting/' },
  ],
});

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

test('portal status decoder rejects unsafe routes, duplicate IDs and malformed permission data', () => {
  const status = validPortalStatus();
  assert.deepEqual(decodePortalStatus(status), status);
  assert.equal(decodePortalStatus({ ...status, manage: true }).manage, true);
  assert.equal(decodePortalStatus({ ...status, manage: 'yes' }).manage, false);
  assert.equal(decodePortalStatus({ ...status, remoteDesktop: true }).remoteDesktop, true);
  // A gateway from before the button does not send the field.
  assert.equal(decodePortalStatus({ ...status, remoteDesktop: undefined }).remoteDesktop, false);
  for (const value of [
    null,
    { ...status, role: 'admin' },
    { ...status, apiVersion: 2 },
    { ...status, apps: [status.apps[0], status.apps[0]] },
    ...['https://evil.example/', '//evil.example/', '/apps/camera/../lighting/', '/apps/camera/cameras/?x=1'].map(
      url => ({ ...status, apps: [{ ...status.apps[0], url }] }),
    ),
    { ...status, apps: [{ ...status.apps[0], available: 'false' }] },
  ])
    assert.throws(() => decodePortalStatus(value));
});

test('portal logout fences a delayed status result and serializes authentication mutations', async () => {
  const views = [],
    late = deferred(),
    logout = deferred();
  let reads = 0,
    signal;
  const session = createPortalSession({
    read: async s => {
      signal = s;
      return ++reads === 1 ? validPortalStatus() : late.promise;
    },
    mutate: () => logout.promise,
    render: view => views.push(view.kind),
  });
  await session.resume();
  const pending = session.tick();
  const action = session.action('logout', {});
  assert.equal(signal.aborted, true);
  assert.equal(await session.action('logout', {}), false);
  assert.equal(await session.action('login', {}), false);
  logout.resolve(200);
  await action;
  late.resolve(validPortalStatus());
  await pending;
  assert.deepEqual(views, ['loading', 'authenticated', 'mutating', 'guest']);
});

test('portal failed logout remains fenced through polling and page restoration', async () => {
  const views = [];
  let reads = 0,
    attempts = 0;
  const session = createPortalSession({
    read: async () => {
      reads++;
      return validPortalStatus();
    },
    mutate: async () => (++attempts === 1 ? 503 : 401),
    render: v => views.push(v.kind),
  });
  await session.resume();
  await session.action('logout', {});
  await session.tick();
  session.suspend();
  await session.resume();
  assert.equal(reads, 1);
  assert.equal(views.at(-1), 'logoutFailed');
  await session.action('logout', {});
  assert.equal(views.at(-1), 'guest');
  assert.equal(attempts, 2);
});

test('portal page suspension fences old reads and restores only fresh authorization', async () => {
  const views = [],
    old = deferred();
  let reads = 0;
  const session = createPortalSession({
    read: async () => (++reads === 1 ? old.promise : null),
    mutate: async () => 200,
    render: v => views.push(v.kind),
  });
  const pending = session.resume();
  session.suspend();
  await session.resume();
  old.resolve(validPortalStatus());
  await pending;
  assert.deepEqual(views, ['loading', 'suspended', 'loading', 'guest']);
});

test('portal hides controls on failed status and recovers without repeating an action', async () => {
  const views = [];
  let reads = 0,
    mutations = 0;
  const session = createPortalSession({
    read: async () => {
      if ([2, 4, 5].includes(++reads)) throw Error('offline');
      return validPortalStatus();
    },
    mutate: async () => {
      mutations++;
      return 200;
    },
    render: v => views.push(v.kind),
  });
  await session.resume();
  await session.tick();
  await session.tick();
  assert.deepEqual(views, ['loading', 'authenticated', 'authenticated']);
  await session.tick();
  assert.equal(views.length, 3);
  await session.tick();
  await session.tick();
  assert.deepEqual(views.slice(3), ['unavailable', 'authenticated']);
  assert.equal(mutations, 0);
});

test('portal page restoration waits for an in-flight login without sending another mutation', async () => {
  const views = [],
    login = deferred();
  let reads = 0,
    mutations = 0;
  const session = createPortalSession({
    read: async () => (++reads === 1 ? null : validPortalStatus()),
    mutate: () => {
      mutations++;
      return login.promise;
    },
    render: v => views.push(v.kind),
  });
  await session.resume();
  const pending = session.action('login', {});
  session.suspend();
  await session.resume();
  assert.equal(reads, 1);
  assert.equal(views.at(-1), 'mutating');
  login.resolve(200);
  await pending;
  assert.equal(views.at(-1), 'authenticated');
  assert.equal(mutations, 1);
});

test('portal permits explicit logout while a previously authenticated status is unavailable', async () => {
  let reads = 0,
    mutations = 0,
    view;
  const session = createPortalSession({
    read: async () => {
      if (++reads === 1) return validPortalStatus();
      throw Error('offline');
    },
    mutate: async () => {
      mutations++;
      return 200;
    },
    render: v => {
      view = v;
    },
  });
  await session.resume();
  await session.tick();
  await session.tick();
  assert.equal(view.kind, 'unavailable');
  assert.equal(view.canLogout, true);
  assert.equal(await session.action('login', {}), false);
  assert.equal(await session.action('logout', {}), true);
  assert.equal(view.kind, 'guest');
  assert.equal(mutations, 1);
});

test('portal stops waiting for a module import at cancellation and handles its late rejection', async () => {
  const { waitForPortalTask } = await import('../platform/portal-session.mjs');
  const controller = new AbortController(),
    late = deferred();
  const waiting = waitForPortalTask(late.promise, controller.signal);
  controller.abort(new Error('deadline'));
  await assert.rejects(waiting, /deadline/);
  late.reject(Error('late import failure'));
  await Promise.resolve();
  assert.equal(await waitForPortalTask(Promise.resolve('ready'), new AbortController().signal), 'ready');
});

test('portal page wiring does not publish a login completed after pagehide until pageshow', async () => {
  const { script } = await import('../platform/gateway-page.mts');
  const portal = await import('../platform/portal-session.mjs');
  const events = new Map(),
    renderings = [];
  let reads = 0;
  const loginReply = deferred();
  const nodes = new Map(
    [
      '#theme',
      '#login',
      '#login-help',
      '#manage',
      '#logout',
      '#gateway-route',
      '#notice',
      '#apps',
      '#home-shortcuts',
    ].map(id => [
      id,
      {
        hidden: true,
        disabled: false,
        addEventListener: (name, fn) => events.set(id + ':' + name, fn),
      },
    ]),
  );
  const login = nodes.get('#login');
  login.elements = { key: { value: 'key' } };
  login.querySelector = () => ({ disabled: false });
  const window = { addEventListener: (name, fn) => events.set(name, fn) };
  window.parent = window;
  const document = { querySelector: id => nodes.get(id), addEventListener: () => {}, hidden: false };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const context = {
    ...portal,
    readJson,
    createRemoteDesktop: () => ({ allow() {} }),
    window,
    document,
    AbortSignal,
    FormData: class {
      get() {
        return 'value';
      }
      has() {
        return true;
      }
    },
    setInterval: () => 0,
    loadDashboard: async () => ({ renderDashboard: rows => renderings.push(rows) }),
    fetch: async path =>
      path === '/session'
        ? loginReply.promise
        : ++reads === 1
          ? { status: 401, ok: false }
          : Response.json(validPortalStatus()),
  };
  runInNewContext(
    script
      .replace(/^import .*(?:portal-(?:session|json)|remote-desktop)\.js';$/gm, '')
      .replace("import('/assets/gateway-home.js')", 'loadDashboard()'),
    context,
  );
  await flush();
  assert.equal(login.hidden, false);
  events.get('#login:submit')({ preventDefault() {} });
  events.get('pagehide')();
  loginReply.resolve({ status: 200, ok: true });
  await flush();
  assert.equal(reads, 1);
  assert.equal(nodes.get('#apps').hidden, true);
  assert.equal(renderings.length, 0);
  events.get('pageshow')({ persisted: true });
  await flush();
  assert.equal(reads, 2);
  assert.equal(nodes.get('#apps').hidden, false);
  assert.deepEqual(renderings.at(-1), validPortalStatus().apps);
});

test('portal reports a failed signed dashboard load without switching versions or reloading', async () => {
  const { script } = await import('../platform/gateway-page.mts');
  const portal = await import('../platform/portal-session.mjs');
  const nodes = new Map(
    [
      '#theme',
      '#login',
      '#login-help',
      '#manage',
      '#logout',
      '#gateway-route',
      '#notice',
      '#apps',
      '#home-shortcuts',
    ].map(id => [
      id,
      {
        hidden: true,
        disabled: false,
        addEventListener() {},
      },
    ]),
  );
  nodes.get('#login').querySelector = () => ({ disabled: false });
  const base = '/ui/' + 'a'.repeat(64) + '/';
  const window = { addEventListener() {} };
  window.parent = window;
  const attempted = [];
  const document = {
    querySelector: id => (id === 'meta[name="homehub-dashboard"]' ? { content: base } : nodes.get(id)),
    addEventListener() {},
    hidden: false,
  };
  const context = {
    ...portal,
    readJson,
    createRemoteDesktop: () => ({ allow() {} }),
    window,
    document,
    AbortSignal,
    setInterval: () => 0,
    loadDashboard: async path => {
      attempted.push(path);
      throw new Error('retired release');
    },
    fetch: async () => Response.json(validPortalStatus()),
  };
  runInNewContext(
    script
      .replace(/^import .*(?:portal-(?:session|json)|remote-desktop)\.js';$/gm, '')
      .replace("import(dashboardBase + 'gateway-home.js')", "loadDashboard(dashboardBase + 'gateway-home.js')")
      .replace("import('/assets/gateway-home.js')", "loadDashboard('/assets/gateway-home.js')"),
    context,
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempted, [base + 'gateway-home.js']);
  assert.equal(nodes.get('#apps').hidden, true);
  assert.match(nodes.get('#notice').textContent, /רעננו את הדף ידנית/);
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as secureServer } from 'node:https';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { mountedHtml } from '../platform/gateway-proxy.mjs';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

const run = promisify(execFile);
const deviceId = 'a'.repeat(24);
const lamp = { name: 'מנורת בדיקה', online: true, pending: false, seen: 100, active_profile: null,
  device: { id: deviceId, model: 'lamp.test', ip: '192.168.1.2', firmware: '1', commands: ['cron_get'] },
  state: { main_power: true, ambient_power: true, main_brightness: 45, ambient_rgb: 0xefa045 },
  profiles: [], schedules: [], history: [], health: { components: { scheduler: { state: 'running' } } } };
const plug = { id: deviceId, name: 'מתג בדיקה', alias: '', room: 'מטבח', model: 'plug', favorite: 0, busy: false,
  online: true, auth_required: false, state: 'off', watts: null, remaining: null, reading_age: 0, source: 'udp', tcp: null, power: true,
  timer: false, schedules: true, auto_shutdown: false, auto_seconds: null,
  schedule_summary: { active: 0, stale: false, next: null } };
const snapshot = { discovery: 'listening', storage_error: false, devices: [plug], alerts: [] };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('Lighting and Switcher render on loopback and mounted HTTPS and recover freshness without replaying writes', { timeout: 120000 }, async t => {
  assert.ok(process.env.PLAYWRIGHT_PATH, 'Set PLAYWRIGHT_PATH to the installed Playwright entry.');
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const workspace = await testWorkspace(t, 'device-ui');
  const cert = await testCertificate(workspace);
  const key = await readFile(join(workspace, 'lan-key.pem'));
  const apps = ['lighting', 'switcher'];
  for (const app of apps) await run(process.execPath, ['scripts/build-device-web.mjs', app, join(workspace, app)]);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  for (const app of apps) await t.test(app, async () => {
    let reachable = true;
    const clients = new Set();
    const actions = [];
    const socketPath = '/api/events';
    function handle(req, res) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname.replace(new RegExp('^/apps/' + app + '/'), '/');
      const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (app === 'switcher' && path === socketPath) {
        if (!reachable) return json({}, 503);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify(snapshot) + '\n\n');
        clients.add(res);
        res.once('close', () => clients.delete(res));
        return;
      }
      if (path.startsWith('/api/')) {
        if (req.method !== 'GET') {
          const chunks = [];
          req.on('data', part => chunks.push(part));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString());
            actions.push({ path, body });
            const outcome = { state: 'verified', code: 'verified', retryable: false };
            json(app === 'lighting' ? { status: 'verified', state: lamp.state, outcome } : { result: 'verified', outcome });
          });
          return;
        }
        if (path === '/api/lighting/overview') return reachable ? json(lamp) : json({}, 503);
        if (path.endsWith('/schedules')) return json({ items: [], revision: 'a'.repeat(24), read_at: 100 });
        if (path.endsWith('/timer')) return json({ timers: [], verified: true });
        return json({});
      }
      const asset = path === '/' ? 'index.html' : path.slice(1);
      if (!/^(?:index\.html|assets\/[\w.-]+|lamp\.svg|lighting\.webmanifest)$/.test(asset)) return res.writeHead(404).end();
      const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', webmanifest: 'application/manifest+json' }[asset.split('.').at(-1)];
      void readFile(join(workspace, app, asset)).then(bytes => res.writeHead(200, { 'Content-Type': type }).end(bytes),
        () => res.writeHead(404).end());
    }
    const local = createServer(handle);
    const secure = secureServer({ cert, key }, handle);
    const localPort = await listen(local);
    const securePort = await listen(secure);
    const contexts = [];
    try {
      for (const https of [false, true]) {
        const context = await browser.newContext({ ignoreHTTPSErrors: https, viewport: https ? { width: 390, height: 844 } : { width: 1280, height: 850 } });
        contexts.push(context);
        const page = await context.newPage();
        const errors = [];
        let wire;
        page.on('pageerror', error => errors.push(error.message));
        if (app === 'lighting') await page.routeWebSocket('**/api/events', socket => {
          wire = socket;
          if (reachable) socket.send(JSON.stringify(lamp));
          else void socket.close();
        });
        await page.goto(https ? `https://localhost:${securePort}/apps/${app}/` : `http://127.0.0.1:${localPort}/`);
        const name = page.getByRole('heading', { name: app === 'lighting' ? lamp.name : plug.name });
        await name.waitFor();
        assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.getByRole('button', { name: 'מצב בהיר' }).click();
        assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
        if (!https) {
          const action = page.getByRole('button', { name: app === 'lighting' ? 'כיבוי הכול' : '⏻ הפעלה', exact: true });
          await action.click();
          await page.getByRole('status').filter({ hasText: 'אומת' }).first().waitFor();
          reachable = false;
          if (app === 'lighting') await wire.close();
          else for (const client of clients) client.destroy();
          await page.getByRole('status').filter({ hasText: 'מידע ישן' }).waitFor();
          assert.equal(await action.isDisabled(), true);
          reachable = true;
          await page.getByRole('status').filter({ hasText: app === 'lighting' ? 'המנורה מחוברת' : 'מחובר' }).waitFor();
          assert.equal(actions.length, 1);
          const expected = app === 'lighting' ? { main_power: false, ambient_power: false, transition_ms: 0 } : { on: true };
          assert.deepEqual(actions[0].body, expected);
        } else {
          await page.getByRole('button', { name: 'תזמונים', exact: true }).click();
          await page.getByText(app === 'lighting' ? 'דורש שרת HomeHub פעיל' : 'התזמונים נשמרים ומופעלים במכשיר.', { exact: false }).waitFor();
        }
        assert.deepEqual(errors, []);
        await context.close();
      }
    } finally {
      await Promise.all(contexts.map(context => context.close()));
      for (const server of [local, secure]) { server.closeAllConnections(); server.close(); }
    }
  });
});

test('the Camera React shell preserves the live workspace, recording navigation and theme', { timeout: 60000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const workspace = await testWorkspace(t, 'camera-ui');
  await run(process.execPath, ['scripts/build-device-web.mjs', 'camera', workspace]);
  const mount = '/apps/camera';
  const cameras = [{ id: deviceId, name: 'כניסה' }, { id: 'b'.repeat(24), name: 'חצר' }];
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname.slice(mount.length);
    if (path === '/api/cameras' || path === '/api/device-capabilities') {
      const value = path === '/api/cameras' ? { cameras } : { devices: cameras.map(({ id }) => ({ id, recordings: true })) };
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    }
    if (path === '/assets/runtime.js') return res.writeHead(200, { 'Content-Type': types.js })
      .end('export const mount = ' + JSON.stringify(mount) + '; export const home = location.origin;');
    const name = path === '/cameras/' ? 'cameras.html' : path === '/cameras/recordings/' ? 'recordings.html' : path.split('/').at(-1);
    if (!name || !/^[-\w]+\.(?:html|js|css|svg)$/.test(name)) return res.writeHead(404).end();
    const dir = ['cameras.html', 'recordings.html', 'camera-shell.js'].includes(name) ? workspace :
      ['base.css', 'icons.svg', 'favicon.svg'].includes(name) ? 'shared/ui' : 'apps/camera/public';
    void readFile(join(dir, name), 'utf8').then(content => {
      const extension = name.split('.').at(-1);
      res.writeHead(200, { 'Content-Type': types[extension] })
        .end(extension === 'html' ? mountedHtml(content, 'camera', '') : content);
    }, () => res.writeHead(404).end());
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 840 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + port + mount + '/cameras/');
  await page.getByRole('button', { name: 'מעבר למצב בהיר' }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  const cards = page.locator('#camera-grid > [data-id]');
  await cards.nth(1).waitFor();
  await cards.first().locator('[data-action=focus]').click();
  await page.locator('#focus-bar').waitFor();
  assert.equal(await cards.nth(1).isVisible(), false);
  await page.locator('#leave-focus').click();
  await cards.nth(1).waitFor();
  assert.equal(await page.locator('#stop-all').isDisabled(), true);
  await page.getByRole('link', { name: 'הקלטות', exact: true }).click();
  await page.getByRole('heading', { name: 'הקלטות מצלמות' }).waitFor();
  await page.locator('#review-camera:enabled').waitFor();
  assert.equal(await page.locator('#review-camera option').count(), 2);
  await page.getByRole('button', { name: 'מעבר למצב כהה' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
  assert.deepEqual(errors, []);
});

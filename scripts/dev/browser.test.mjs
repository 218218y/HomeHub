import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components, root } from './config.mjs';
import { startComponent } from './server.mjs';

const executablePath = process.env.BROWSER_PATH ?? join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe');
const playwright = process.env.PLAYWRIGHT_PATH ?? join(components.dreame.packageRoot, 'node_modules/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(playwright).href);

async function isolatedPort(component) {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return { ...component, port, origin: 'http://127.0.0.1:' + port };
}

const ready = {
  hub: '#home-apps a', camera: '#camera-theme button', dreame: '#root button', climate: '#root button',
  lighting: '#app button', switcher: '#app button', aircare: '#app button',
};

test('All seven source interfaces run in Edge and navigation stays in DEV', { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const map = Object.fromEntries(await Promise.all(Object.entries(components).map(async ([id, component]) => [id, await isolatedPort(component)])));
  const selected = Object.keys(map);
  const servers = [];
  t.after(async () => { await Promise.all(servers.map(server => server.close())); });
  for (const id of selected) servers.push(await startComponent(map[id], selected, map));
  const context = await browser.newContext();
  const origins = new Set(Object.values(map).map(component => component.origin));
  const outside = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (origins.has(new URL(url).origin)) return route.continue();
    outside.push(new URL(url).origin);
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(map.hub.origin + '/apps/aircare');
  assert.equal(new URL(page.url()).origin, map.aircare.origin);
  await page.goto(map.aircare.origin + '/home');
  assert.equal(new URL(page.url()).origin, map.hub.origin);
  for (const id of selected) {
    await t.test(id, async () => {
      const component = map[id];
      assert.equal((await page.goto(component.origin + component.page)).status(), 200);
      await page.locator('[role="note"]').getByText('DEV', { exact: false }).waitFor();
      await page.locator(ready[id]).first().waitFor();
    });
  }
  await page.goto(map.hub.origin);
  await page.evaluate(entries => {
    for (const [port, id] of entries) document.cookie = `homehub_shortcuts_v1_${port}=${encodeURIComponent(JSON.stringify([id]))}; Path=/; SameSite=Strict`;
    window.dispatchEvent(new Event('homehub:shortcuts-changed'));
  }, [[map.lighting.port, 'demo-lamp'], [map.aircare.port, '386af412'], [map.switcher.port, '000000000000000000000001'], [map.climate.port, 'demo-climate']]);
  for (const [app, label, path, check] of [
    ['lighting','תאורה ראשית · כיבוי','/api/lighting/overview', data => data.state.main_power === false],
    ['aircare','כיבוי','/api/devices', data => data.devices[0].values.power === false],
    ['switcher','הפעלה','/api/devices', data => data.devices[0].state === 'on'],
    ['climate','העלאת טמפרטורה','/api/overview', data => data.devices[0].state.temperature === 25],
  ]) {
    const card = page.locator(`#home-shortcuts .home-shortcut[data-app="${app}"]`);
    await card.locator('.native-shortcut').waitFor();
    assert.equal(await card.locator('iframe').count(), 0);
    await card.getByRole('button', { name: label, exact:true }).click();
    await card.getByText('הפעולה אומתה מול המכשיר.', {exact:true}).waitFor();
    const response = await fetch(map[app].origin + path);
    assert.ok(check(await response.json()), app);
  }
  await page.goto(map.hub.origin + '/manage/');
  await page.locator('#services').waitFor();
  await page.goto(map.camera.origin + '/cameras/recordings/');
  await page.locator('.review-camera-picker summary').waitFor();
  assert.deepEqual(outside, []);
  assert.deepEqual(errors, []);
});

test('React, CSS and shared component edits refresh AirCare with local state intact', { timeout: 90000 }, async t => {
  const state = join(root, '.test-state');
  await mkdir(state, { recursive: true });
  const workspace = await mkdtemp(join(state, 'dev-browser-'));
  let browser, server;
  t.after(async () => {
    await browser?.close();
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath });
  const source = join(workspace, 'apps/aircare/web');
  const sharedDirectory = join(workspace, 'shared/ui');
  await mkdir(join(workspace, 'hub'));
  await Promise.all([
    cp(components.aircare.source, source, { recursive: true }),
    cp(join(root, 'shared/ui'), sharedDirectory, { recursive: true }),
    cp(join(root, 'hub/tsconfig.json'), join(workspace, 'hub/tsconfig.json')),
  ]);
  const app = { ...await isolatedPort(components.aircare), source };
  server = await startComponent(app, ['hub', 'aircare'], { ...components, aircare: app }, { sharedDirectory });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const websocket = page.waitForEvent('websocket', { predicate: socket => socket.url().includes('token=') });
  await page.goto(app.origin);
  await websocket;
  await page.getByRole('button', { name: 'ניהול חיבור המטהר' }).click();
  await page.getByRole('button', { name: 'עדכון חיבור מחשבון Xiaomi' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await page.evaluate(() => { globalThis.homeHubDevTest = true; });
  async function replace(file, contents) {
    const candidate = file + '.edit';
    await writeFile(candidate, contents);
    await rename(candidate, file);
  }
  const appFile = join(source, 'app.tsx');
  const appCode = await readFile(appFile, 'utf8');
  const update = appCode.replace('שליטה מקומית · הנתונים נקראים מהמטהר', 'בדיקת רענון');
  assert.notEqual(update, appCode);
  await replace(appFile, update);
  await page.getByText('בדיקת רענון').waitFor();
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => globalThis.homeHubDevTest), true);
  const css = join(source, 'style.css');
  await replace(css, (await readFile(css, 'utf8')) + '\n:root { --dev-hmr-test: current; }');
  await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--dev-hmr-test').trim() === 'current');
  await dialog.waitFor();
  const shared = join(sharedDirectory, 'react/AppHeader.tsx');
  const sharedCode = await readFile(shared, 'utf8');
  const tag = sharedCode.match(/<header\b/)?.[0];
  assert.ok(tag, 'expected the production header component');
  await replace(shared, sharedCode.replace(tag, '<header data-dev-hmr-test="updated"'));
  await page.locator('[data-dev-hmr-test="updated"]').waitFor();
  await replace(appFile, update + '\nconst broken = ;');
  await page.locator('vite-error-overlay').waitFor({ state: 'attached' });
  await replace(appFile, update.replace('בדיקת רענון', 'רענון שוחזר'));
  await page.locator('vite-error-overlay').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'ניהול חיבור המטהר' }).waitFor();
  assert.ok((await page.request.get(app.origin + '/api/devices')).ok());
});

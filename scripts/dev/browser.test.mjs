import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { testWorkspace } from '../../tests/workspace.mjs';
import { components, root } from './config.mts';
import { startComponent } from './server.mts';

const executablePath =
  process.env.BROWSER_PATH ??
  join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe');
const playwright = process.env.PLAYWRIGHT_PATH ?? join(root, 'node_modules/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(playwright).href);
const browserTimeout = 12_000;

async function navigate(page, url) {
  const response = await page.goto(url, { waitUntil: 'commit' });
  assert.equal(response?.status(), 200, `Expected a DEV page at ${url}`);
}

async function isolatedPort(component) {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return { ...component, port, origin: 'http://127.0.0.1:' + port };
}

/** A chosen button has a fill of its own. The style of a button under the mouse must not take that fill away. */
async function assertChosenButtonsReadable(page, app) {
  const theme = value => page.evaluate(next => window.homeHubPresentation.set(next), value);
  let checked = 0;
  for (const name of ['dark', 'light']) {
    await theme(name);
    for (const button of await page.locator('button[aria-pressed="true"]:enabled:visible').all()) {
      await button.hover();
      const { label, ratio } = await button.evaluate(async element => {
        await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished));
        const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const layers = [];
        for (let node = element; node; node = node.parentElement)
          layers.unshift(getComputedStyle(node).backgroundColor);
        const paint = color => {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(value =>
            value <= 10 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4,
          );
          return r * 0.2126 + g * 0.7152 + b * 0.0722;
        };
        const ground = layers.map(paint).at(-1);
        const ink = paint(getComputedStyle(element).color);
        return {
          label: element.getAttribute('aria-label') ?? element.textContent,
          ratio: (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05),
        };
      });
      assert.ok(ratio >= 4.5, `${app}, ${name}: "${label}" under the mouse has a contrast of ${ratio.toFixed(2)}`);
      checked++;
    }
  }
  return checked;
}

const ready = {
  hub: '#home-apps a[data-state="ready"]',
  camera: '#camera-grid .camera-card:not([data-catalog-pending])',
  dreame: '#root button',
  climate: '#root button',
  lighting: '#app button',
  switcher: '#app button',
  aircare: '#app button',
};

test('All seven source interfaces run in Edge and navigation stays in DEV', { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ executablePath, timeout: browserTimeout });
  const servers = [];
  t.after(async () => {
    try {
      await browser.close();
    } finally {
      await Promise.all(servers.map(server => server.close()));
    }
  });
  const map = Object.fromEntries(
    await Promise.all(Object.entries(components).map(async ([id, component]) => [id, await isolatedPort(component)])),
  );
  const selected = Object.keys(map);
  const context = await browser.newContext();
  context.setDefaultTimeout(browserTimeout);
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
  for (const id of selected) {
    const component = map[id];
    const url = component.origin + component.page;
    try {
      // Vite can still scan and bundle dependencies after listen(). Wait for
      // this page to render before starting another cold optimizer.
      const server = await startComponent(component, selected, map);
      if (t.signal.aborted) await server.close();
      t.signal.throwIfAborted();
      servers.push(server);
      await navigate(page, url);
      await Promise.all([
        page.locator('[role="note"]').getByText('DEV', { exact: false }).waitFor(),
        page.locator(ready[id]).first().waitFor(),
      ]);
      const chosen = await assertChosenButtonsReadable(page, id);
      t.diagnostic(`${id} ready, ${chosen} chosen buttons under the mouse`);
    } catch (cause) {
      throw new Error(`DEV ${id} failed to start or render at ${url}`, { cause });
    }
  }
  await navigate(page, map.hub.origin + '/apps/aircare');
  assert.equal(new URL(page.url()).origin, map.aircare.origin);
  await navigate(page, map.aircare.origin + '/home');
  assert.equal(new URL(page.url()).origin, map.hub.origin);
  await page.locator(ready.hub).first().waitFor();
  await page.evaluate(
    entries => {
      for (const [port, id] of entries)
        document.cookie = `homehub_shortcuts_v1_${port}=${encodeURIComponent(JSON.stringify([id]))}; Path=/; SameSite=Strict`;
      window.dispatchEvent(new Event('homehub:shortcuts-changed'));
    },
    [
      [map.lighting.port, 'demo-lamp'],
      [map.aircare.port, '386af412'],
      [map.switcher.port, '000000000000000000000001'],
      [map.climate.port, 'demo-climate'],
    ],
  );
  for (const [app, label, path, check] of [
    ['lighting', 'תאורה ראשית · כיבוי', '/api/lighting/overview', data => data.state.main_power === false],
    ['aircare', 'כיבוי', '/api/devices', data => data.devices[0].values.power === false],
    ['switcher', 'הפעלה', '/api/devices', data => data.devices[0].state === 'on'],
    ['climate', 'העלאת טמפרטורה', '/api/overview', data => data.devices[0].state.temperature === 25],
  ]) {
    const card = page.locator(`#home-shortcuts .home-shortcut[data-app="${app}"]`);
    await card.locator('.native-shortcut').waitFor();
    assert.equal(await card.locator('iframe').count(), 0);
    await card.getByRole('button', { name: label, exact: true }).click();
    await card.getByText('הפעולה אומתה מול המכשיר.', { exact: true }).waitFor();
    const response = await fetch(map[app].origin + path, {
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(browserTimeout)]),
    });
    assert.ok(check(await response.json()), app);
  }
  await navigate(page, map.hub.origin + '/manage/');
  await page.locator('#services [data-state="ready"]').first().waitFor();
  await navigate(page, map.camera.origin + '/cameras/recordings/');
  await page.locator('.review-camera-picker summary').waitFor();
  assert.deepEqual(outside, []);
  assert.deepEqual(errors, []);
});

test('React, CSS and shared component edits refresh AirCare with local state intact', { timeout: 90000 }, async t => {
  let browser, server;
  const workspace = await testWorkspace(t, 'dev-browser', async () => {
    try {
      await browser?.close();
    } finally {
      await server?.close();
    }
  });
  browser = await chromium.launch({ executablePath, timeout: browserTimeout });
  const source = join(workspace, 'apps/aircare/web');
  const sharedDirectory = join(workspace, 'shared/ui');
  await mkdir(join(workspace, 'hub'));
  await Promise.all([
    cp(components.aircare.source, source, { recursive: true }),
    cp(join(root, 'shared/ui'), sharedDirectory, { recursive: true }),
    cp(join(root, 'hub/tsconfig.json'), join(workspace, 'hub/tsconfig.json')),
    cp(join(root, 'tsconfig.base.json'), join(workspace, 'tsconfig.base.json')),
    cp(join(root, 'tsconfig.web.json'), join(workspace, 'tsconfig.web.json')),
  ]);
  const app = { ...(await isolatedPort(components.aircare)), source };
  server = await startComponent(
    app,
    ['hub', 'aircare'],
    { ...components, aircare: app },
    {
      sharedDirectory,
      cacheDirectory: join(workspace, 'vite-cache'),
    },
  );
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await Promise.all([
    page.waitForEvent('websocket', { predicate: socket => socket.url().includes('token=') }),
    navigate(page, app.origin),
  ]);
  await page.getByRole('button', { name: 'ניהול חיבור המטהר' }).click();
  await page.getByRole('button', { name: 'עדכון חיבור מחשבון Xiaomi' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await page.evaluate(() => {
    globalThis.homeHubDevTest = true;
  });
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
  await page.waitForFunction(
    () => getComputedStyle(document.documentElement).getPropertyValue('--dev-hmr-test').trim() === 'current',
  );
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
  assert.ok((await page.request.get(app.origin + '/api/devices', { timeout: browserTimeout })).ok());
});

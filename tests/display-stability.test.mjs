import { dreameShortcutFixtureId } from '../scripts/dev/fixtures.mts';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components } from '../scripts/dev/config.mts';
import { startComponent } from '../scripts/dev/server.mts';
import { installMockLiveTransport } from './camera-playback-fixture.mjs';
import { buildCloudWeb } from '../scripts/build-cloud-web.mts';
import { testWorkspace } from './workspace.mjs';

const screens = [
  ['hub', '/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['hub', '/manage/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['camera', '/cameras/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['camera', '/cameras/recordings/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['lighting', '/', 'homehub.theme', 'light', '#f4f7f5'],
  ['switcher', '/', 'switcher-theme', 'light', '#f3f5ed'],
  ['aircare', '/', 'aircare-theme', 'light', '#edf4f3'],
  ['climate', '/', 'climate.display-theme', 'dark', '#101c1b'],
  // Dreame opens the real vacuum unless this browser chose the demonstration; the demonstration map is measured here.
  ['dreame', '/', 'dreame.lang', 'en', '#f5f7f4', { 'dreame.mode': 'demo' }],
];
const readiness = {
  'hub/': '#home-apps > a',
  'hub/manage/': '#services [data-state="ready"]',
  'camera/cameras/': '#camera-grid .camera-card:not([data-catalog-pending])',
  'camera/cameras/recordings/': '#review-selection-message',
  'lighting/': '.connection[data-online="true"]',
  'switcher/': '.work .device',
  'aircare/': '.panel.air',
  'climate/': '.device-grid > *',
  'dreame/': '.map-canvas',
};

function maximumSessionShift(entries) {
  let first = -Infinity,
    last = -Infinity,
    total = 0,
    maximum = 0;
  for (const { value, hadRecentInput, startTime } of entries) {
    if (hadRecentInput) continue;
    if (startTime - last >= 1000 || startTime - first >= 5000) {
      first = startTime;
      total = 0;
    }
    last = startTime;
    total += value;
    maximum = Math.max(maximum, total);
  }
  return maximum;
}

test(
  'Saved presentation and home links are available with application scripts held back',
  { timeout: 210000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const ids = [...new Set(screens.map(([id]) => id))];
    for (const id of ids) {
      const server = await startComponent(components[id], ids);
      t.after(() => server.close());
    }
    const report = process.env.HOMEHUB_DISPLAY_REPORT;
    if (report) await mkdir(report, { recursive: true });
    const baseline = process.env.HOMEHUB_DISPLAY_BASELINE === '1';
    for (const [id, path, key, value, color, seed = {}] of screens) {
      await t.test(id + path, async t => {
        const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, colorScheme: 'light' });
        const name = id + path.replaceAll('/', '-');
        t.after(async () => {
          try {
            if (report) await page.context().tracing.stop({ path: join(report, name + '.zip') });
          } finally {
            await page.close();
          }
        });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('response', response => {
          const type = response.request().resourceType();
          if (['document', 'script', 'stylesheet', 'font', 'image'].includes(type) && response.status() >= 400) {
            errors.push(response.status() + ' ' + new URL(response.url()).pathname);
          }
        });
        if (report) {
          await page.context().tracing.start({ screenshots: true, snapshots: true });
        }
        await page.addInitScript(
          ({ key, value, seed }) => {
            localStorage.setItem(key, value);
            for (const [name, item] of Object.entries(seed)) localStorage.setItem(name, item);
            window.shifts = [];
            window.frames = [];
            function record(time) {
              if (window.frames.length >= 480) return;
              const root = document.documentElement;
              if (document.body) {
                const header = document.querySelector('header, .sidebar, .home-tools');
                const rect = header?.getBoundingClientRect();
                window.frames.push({
                  time,
                  theme: root.dataset.theme,
                  background: getComputedStyle(root).backgroundColor,
                  body: getComputedStyle(document.body).backgroundColor,
                  header: rect?.toJSON(),
                });
              }
              requestAnimationFrame(record);
            }
            requestAnimationFrame(record);
            if (PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
              new PerformanceObserver(list => {
                for (const entry of list.getEntries())
                  window.shifts.push({
                    value: entry.value,
                    hadRecentInput: entry.hadRecentInput,
                    startTime: entry.startTime,
                    sources: entry.sources.map(source => ({
                      node: source.node?.nodeName,
                      previous: source.previousRect.toJSON(),
                      current: source.currentRect.toJSON(),
                    })),
                  });
              }).observe({ type: 'layout-shift', buffered: true });
            }
          },
          { key, value, seed },
        );
        const gate = Promise.withResolvers();
        t.after(gate.resolve);
        await page.route(
          url =>
            /\/(home-client|manage-client|client|main|app)\.tsx$|\/assets\/(cameras|recordings)\.js$/.test(
              url.pathname,
            ),
          async route => {
            await gate.promise;
            await route.continue().catch(() => {});
          },
        );
        await page.goto(components[id].origin + path, { waitUntil: 'commit' });
        await page.locator('body').waitFor({ state: 'attached' });
        const sample = () =>
          page.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const root = document.documentElement,
              color = getComputedStyle(root).backgroundColor;
            return {
              theme: root.dataset.theme,
              dir: root.dir,
              scheme: getComputedStyle(root).colorScheme,
              color,
              meta: document.querySelector('meta[name=theme-color]')?.content,
              cards: [...document.querySelectorAll('#home-apps > a')].map(card =>
                card.getBoundingClientRect().toJSON(),
              ),
              shifts: window.shifts,
            };
          });
        const before = await sample();
        if (report) await page.screenshot({ path: join(report, name + 'early.png'), timeout: 5000 });
        gate.resolve();
        await page.waitForLoadState('domcontentloaded');
        if (id === 'hub' && path === '/')
          await page.getByText('פעיל', { exact: true }).first().waitFor({ timeout: 8000 });
        else if (id === 'camera' && path.includes('recordings'))
          await page
            .locator(readiness[id + path])
            .filter({ hasText: 'אין מצלמות זמינות' })
            .waitFor({ timeout: 8000 });
        else
          await page
            .locator(readiness[id + path])
            .first()
            .waitFor({ timeout: 8000 });
        const after = await sample();
        const cls = maximumSessionShift(after.shifts);
        const frames = await page.evaluate(() => window.frames);
        if (report)
          await writeFile(
            join(report, name + '.json'),
            JSON.stringify({ before, after, cls, errors, frames }, null, 2),
          );
        if (baseline) return;
        assert.equal(before.meta, color);
        const rgb = [1, 3, 5].map(index => Number.parseInt(color.slice(index, index + 2), 16)).join(', ');
        assert.equal(before.color, `rgb(${rgb})`);
        if (id === 'dreame') assert.equal(before.dir, 'ltr');
        else assert.equal(before.theme, value);
        assert.equal(before.scheme, id === 'dreame' ? 'light' : value);
        if (id === 'hub' && path === '/') {
          assert.equal(before.cards.length, 6);
          assert.deepEqual(after.cards, before.cards);
        }
        assert.ok(cls <= 0.05, 'Startup CLS ' + cls);
        assert.deepEqual(errors, []);
      });
    }

    await t.test(
      'Camera imports a missing preference without replacing a choice made during transfer',
      { timeout: 15000 },
      async t => {
        for (const mode of ['missing', 'choice', 'invalid']) {
          const chooseDark = mode === 'choice';
          const page = await browser.newPage();
          t.after(() => page.close());
          if (mode === 'invalid')
            await page.addInitScript(() => {
              if (location.pathname.startsWith('/cameras/') && localStorage.getItem('camera-hub.theme') === null) {
                localStorage.setItem('camera-hub.theme', 'invalid');
                localStorage.setItem('camera-hub.layout.v1', '{unfinished');
              }
            });
          const gate = Promise.withResolvers();
          const requested = Promise.withResolvers();
          t.after(gate.resolve);
          await page.route('**/camera-browser-state', async route => {
            requested.resolve();
            await gate.promise;
            await route.fulfill({
              contentType: 'text/html',
              body: `<!doctype html><script>
          addEventListener('message', event => parent.postMessage({ type: 'homehub-camera-preferences', values: {
            'camera-hub.theme': ${JSON.stringify(chooseDark ? 'light' : 'dark')},
            'camera-hub.layout.v1': '{"columns":"3"}',
          } }, event.origin));
        </script>`,
            });
          });
          await page.goto(components.camera.origin + '/cameras/recordings/', { waitUntil: 'domcontentloaded' });
          const requestTimeout = AbortSignal.timeout(2200);
          await Promise.race([
            requested.promise,
            new Promise((_, reject) =>
              requestTimeout.addEventListener('abort', () => reject(new Error('Migration was not requested')), {
                once: true,
              }),
            ),
          ]);
          assert.equal(
            await page.evaluate(() => localStorage.getItem('camera-hub.theme')),
            mode === 'invalid' ? 'invalid' : null,
          );
          if (chooseDark) {
            await page.getByRole('button', { name: 'מעבר למצב כהה' }).click();
            await page.waitForFunction(() => localStorage.getItem('camera-hub.theme') === 'dark');
          }
          gate.resolve();
          await page.waitForFunction(() => localStorage.getItem('camera-hub.layout.v1') === '{"columns":"3"}');
          assert.deepEqual(
            await page.evaluate(() => [
              localStorage.getItem('camera-hub.theme'),
              document.documentElement.dataset.theme,
              document.querySelector('meta[name=theme-color]').content,
            ]),
            ['dark', chooseDark ? 'dark' : 'light', chooseDark ? '#111417' : '#f5f3ee'],
          );
          await page.reload();
          assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
          await page.close();
        }
      },
    );

    await t.test('Cached camera tiles keep their geometry and cannot act until the source is verified', async t => {
      const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
      t.after(() => page.close());
      await page.addInitScript(() =>
        localStorage.setItem('camera-hub.layout.v1', '{"columns":"3","large":["000000000000000000000001"]}'),
      );
      const gate = Promise.withResolvers();
      t.after(gate.resolve);
      let mode = 'fresh';
      await page.route('**/api/cameras', async route => {
        await gate.promise;
        if (mode === 'fresh') return route.continue();
        await route.fulfill({
          json: {
            cameras: [],
            inventoryAvailable: true,
            go2rtcAvailable: mode === 'empty',
            sources: { go2rtc: mode, xiaomi: 'empty' },
          },
        });
      });
      let streams = 0;
      page.on('websocket', socket => {
        if (new URL(socket.url()).pathname === '/stream') streams++;
      });
      await page.goto(components.camera.origin + '/cameras/');
      const tiles = page.locator('#camera-grid .camera-card');
      await tiles.first().waitFor();
      assert.equal(await tiles.count(), 3);
      const first = await tiles.first().elementHandle();
      const before = await first.boundingBox();
      assert.equal(await first.evaluate(node => node.querySelector('[data-action=play]').disabled), true);
      assert.equal(await page.locator('#camera-grid').getAttribute('data-columns'), '3');
      gate.resolve();
      await page.locator('.camera-card:not([data-catalog-pending])').first().waitFor();
      assert.deepEqual(await tiles.first().boundingBox(), before);
      assert.equal(await first.evaluate(node => node === document.querySelector('.camera-card')), true);
      assert.equal(streams, 0);
      const refresh = page.locator('#refresh');
      mode = 'unavailable';
      await refresh.click();
      await page.locator('.camera-card[data-catalog-pending]').first().waitFor();
      assert.equal(await tiles.count(), 3);
      assert.deepEqual(await tiles.first().boundingBox(), before);
      mode = 'empty';
      await refresh.click();
      await page.locator('#empty').waitFor();
      assert.equal(await tiles.count(), 0);
    });

    await t.test('Home hands off only the initial palette through ordinary navigation', async t => {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      t.after(() => page.close());
      await page.addInitScript(origin => {
        if (location.origin === origin) localStorage.setItem('camera-hub.theme', 'light');
      }, components.hub.origin);
      const gate = Promise.withResolvers();
      t.after(gate.resolve);
      await page.route('**/camera-browser-state', async route => {
        await gate.promise;
        await route.abort();
      });
      await page.goto(components.hub.origin);
      const camera = page.locator('#home-apps a[data-app="camera"]');
      await page.waitForFunction(
        () => document.querySelector('#home-apps [data-app="camera"]').hash === '#homehub-theme=light',
      );
      await camera.click();
      await page.waitForURL(components.camera.origin + '/cameras/');
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
      assert.equal(await page.evaluate(() => localStorage.getItem('camera-hub.theme')), null);
    });

    await t.test('Home theme resets local overrides across all six application origins', async t => {
      const context = await browser.newContext({ colorScheme: 'light', reducedMotion: 'reduce' });
      t.after(() => context.close());
      const home = await context.newPage();
      await home.goto(components.hub.origin);
      const pages = new Map();
      for (const id of ids.filter(id => id !== 'hub')) {
        const page = await context.newPage();
        await page.goto(components[id].origin + components[id].page);
        pages.set(id, page);
        await page.evaluate(() => window.homeHubPresentation.set('dark'));
      }
      await home.getByRole('button', { name: 'מעבר למצב כהה' }).click();
      await home.getByRole('button', { name: 'מעבר למצב בהיר' }).click();
      for (const page of pages.values())
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      for (const [id, page] of pages) {
        await page.evaluate(() => window.homeHubPresentation.set('dark'));
        await page.reload();
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
        assert.equal(await home.locator('html').getAttribute('data-theme'), 'light', id);
      }
      const climate = pages.get('climate');
      await climate.evaluate(() => window.homeHubPresentation.cache('light'));
      assert.equal(await climate.locator('html').getAttribute('data-theme'), 'dark');
      await climate.close();
      pages.delete('climate');
      await home.getByRole('button', { name: 'מעבר למצב כהה' }).click();
      await home.getByRole('button', { name: 'מעבר למצב בהיר' }).click();
      for (const page of pages.values())
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      const reopened = await context.newPage();
      await reopened.goto(components.climate.origin);
      await reopened.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await reopened.evaluate(() => window.homeHubPresentation.cache('dark'));
      assert.equal(await reopened.locator('html').getAttribute('data-theme'), 'light');
      const dreame = pages.get('dreame');
      const language = await dreame.locator('html').getAttribute('lang');
      await dreame.getByRole('button', { name: language === 'en' ? 'Switch to dark mode' : 'מעבר למצב כהה' }).click();
      await dreame.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      assert.equal(await dreame.locator('html').getAttribute('lang'), language);
      assert.equal(
        await dreame
          .locator('.panel')
          .first()
          .evaluate(node => getComputedStyle(node).backgroundColor),
        'rgb(29, 44, 39)',
      );
      assert.equal(await home.locator('html').getAttribute('data-theme'), 'light');
    });

    await t.test('Management keeps service panels and core controls across initial loading', async t => {
      const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
      t.after(() => page.close());
      const gate = Promise.withResolvers();
      t.after(gate.resolve);
      await page.route('**/api/v1/system/status', async route => {
        await gate.promise;
        await route.continue();
      });
      await page.goto(components.hub.origin + '/manage/');
      const panel = page.locator('#services [data-app="camera"]');
      assert.equal(await panel.count(), 1, 'Camera has a stable registry panel before the status response');
      const handle = await panel.elementHandle();
      const action = panel.getByRole('button', { name: 'הפעל', exact: true });
      assert.equal(await action.isDisabled(), true);
      const before = await panel.boundingBox();
      gate.resolve();
      await page.locator('#services [data-app="camera"][data-state="ready"]').waitFor();
      assert.equal(
        await handle.evaluate(node => node === document.querySelector('#services [data-app="camera"]')),
        true,
      );
      assert.deepEqual(await panel.boundingBox(), before);
    });

    await t.test('The early shell remains usable when storage is blocked', async t => {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      t.after(() => page.close());
      await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new DOMException('Blocked', 'SecurityError');
          },
        });
      });
      await page.goto(components.hub.origin);
      assert.equal(await page.locator('#home-apps a').count(), 6);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
      await page.getByRole('button', { name: 'מעבר למצב כהה' }).click();
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
      await page.getByRole('link', { name: 'ניהול מערכת' }).click();
      await page.getByRole('heading', { name: 'רכיבים' }).waitFor();
      await page.goBack();
      assert.equal(await page.locator('#home-apps a').count(), 6);
    });

    await t.test('Home card geometry is stable across viewport and status updates', async t => {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      t.after(() => page.close());
      for (const width of [390, 560, 768, 980, 1280, 1920]) {
        const gate = Promise.withResolvers();
        const endpoint = '**/api/v1/system/status';
        const delay = async route => {
          await gate.promise;
          await route.continue();
        };
        await page.route(endpoint, delay);
        try {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(components.hub.origin);
          const boxes = () =>
            page.locator('#home-apps a').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().toJSON()));
          const before = await boxes();
          assert.equal(before.length, 6);
          assert.ok(
            await page.locator('#home-apps a').evaluateAll(cards =>
              cards.every(card => {
                const box = card.getBoundingClientRect(),
                  visual = card.querySelector('.app-visual').getBoundingClientRect();
                const copy = card.querySelector('.app-copy').getBoundingClientRect();
                return (
                  visual.width >= box.width * 0.35 && visual.height >= box.height - 2 && visual.right <= copy.left + 1
                );
              }),
            ),
            'art fills the left side of each launcher',
          );
          gate.resolve();
          await page.getByText('פעיל', { exact: true }).first().waitFor();
          assert.deepEqual(await boxes(), before, width + ' CSS px');
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        } finally {
          gate.resolve();
          await page.unroute(endpoint, delay);
        }
      }
    });

    await t.test('Home shortcuts pack mixed heights and persist cross-app drag and keyboard ordering', async t => {
      const page = await browser.newPage({ viewport: { width: 1100, height: 1000 }, reducedMotion: 'reduce' });
      t.after(() => page.close());
      await page.addInitScript(() => {
        Object.defineProperty(window, 'MediaSource', { configurable: true, value: undefined });
        Object.defineProperty(window, 'ManagedMediaSource', { configurable: true, value: undefined });
        window.shortcutResizeErrors = [];
        window.addEventListener('error', event => {
          if (event.message?.includes('ResizeObserver loop')) window.shortcutResizeErrors.push(event.message);
        });
      });
      // Keep the native card expectation independent of the production predicate.
      const selected = [
        ['aircare', '386af412'],
        ['camera', '1'.padStart(24, '0')],
        ['climate', 'demo-climate'],
        ['dreame', dreameShortcutFixtureId],
        ['switcher', '000000000000000000000001'],
        ['lighting', 'demo-lamp'],
      ].map(([app, id]) => ({ app, port: components[app].port, id }));
      const initial = selected.map(({ app, port, id }) => `${app}:${port}:${id}`);
      const native = ['aircare', 'climate', 'dreame', 'switcher', 'lighting'];
      const heights = { camera: 110 };
      await page.addInitScript(
        ({ selected, initial, origin }) => {
          if (location.origin !== origin || window !== window.top) return;
          for (const { port, id } of selected)
            document.cookie = `homehub_shortcuts_v1_${port}=${encodeURIComponent(JSON.stringify([id]))}; Path=/; SameSite=Strict`;
          if (!localStorage.getItem('homehub.shortcut-order.v1'))
            localStorage.setItem('homehub.shortcut-order.v1', JSON.stringify(initial));
        },
        { selected, initial, origin: components.hub.origin },
      );
      // Only the remaining Camera frame needs synthetic content. Native
      // cards read and write through the real Hub relay and DEV service fixtures.
      await page.route(
        url => url.searchParams.has('homeShortcut'),
        async route => {
          const url = new URL(route.request().url());
          const id = url.searchParams.get('homeShortcut');
          const app = selected.find(item => item.id === id)?.app;
          if (!Object.hasOwn(heights, app) || url.origin !== components[app].origin) return route.continue();
          await route.fulfill({
            contentType: 'text/html',
            body: `<body style="margin:0"><button onclick="this.dataset.clicked=String(Number(this.dataset.clicked || 0)+1)">Fixture</button><script>
        parent.postMessage(${JSON.stringify({ type: 'homehub:shortcut-size:v1', id, height: heights[app] })}, ${JSON.stringify(components.hub.origin)});
        </script></body>`,
          });
        },
      );
      const writes = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (
          url.origin === components.hub.origin &&
          url.pathname.startsWith('/api/v1/shortcuts/') &&
          request.method() !== 'GET'
        ) {
          writes.push({ path: url.pathname, method: request.method(), body: request.postDataJSON() });
        }
      });
      await page.goto(components.hub.origin);
      const tiles = page.locator('.home-shortcut-grid > article');
      const keys = () => tiles.evaluateAll(cards => cards.map(card => card.dataset.id));
      const tile = app => page.locator(`.home-shortcut[data-app="${app}"]`);
      async function waitForCards() {
        const camera = tile('camera');
        const compatibility = camera.getByRole('button', { name: 'פתיחת תצוגת תאימות' });
        await compatibility.waitFor();
        assert.equal(await camera.locator('iframe').count(), 0, 'compatibility requires a fresh choice');
        assert.equal(await camera.locator('header a').getAttribute('href'), '/cameras/');
        await compatibility.click();
        try {
          await page.waitForFunction(
            ({ native, heights, count }) => {
              const card = app => document.querySelector(`.home-shortcut[data-app="${app}"]`);
              return (
                document.querySelectorAll('.home-shortcut-grid > article').length === count &&
                native.every(app => card(app)?.querySelector('.native-shortcut [data-online="true"]')) &&
                Object.entries(heights).every(
                  ([app, height]) => card(app)?.querySelector('iframe')?.style.height === `${height}px`,
                )
              );
            },
            { native, heights, count: selected.length },
          );
        } catch (error) {
          const observed = await tiles
            .evaluateAll(cards =>
              cards.map(card => ({
                app: card.dataset.app,
                id: card.dataset.id,
                online: card.querySelector('.native-shortcut [data-online]')?.dataset.online,
                status: card.querySelector('[role="status"]')?.textContent,
                frameHeight: card.querySelector('iframe')?.style.height,
              })),
            )
            .catch(() => []);
          t.diagnostic('Mixed dashboard readiness: ' + JSON.stringify(observed));
          throw error;
        }
        for (const app of native) {
          assert.equal(await tile(app).locator('iframe').count(), 0, `${app} must not load an embedded app`);
          assert.ok(
            (await tile(app).locator('.native-shortcut-actions button').count()) > 0,
            `${app} must expose native controls`,
          );
        }
        assert.equal(await page.locator('.home-shortcut iframe').count(), Object.keys(heights).length);
      }
      await waitForCards();
      assert.deepEqual(await keys(), initial);
      const readings = {
        climate: 'טמפרטורת יעד',
        aircare: 'חלקיקים עדינים · PM2.5',
        lighting: 'עוצמת תאורה',
        switcher: 'צריכת חשמל',
      };
      for (const app of native) {
        const card = tile(app);
        assert.ok(
          await card.locator('.shortcut-reading .app-art').isVisible(),
          `${app} keeps its illustration beside the device reading`,
        );
        assert.ok(await card.locator('.shortcut-reading-value').isVisible(), `${app} has a primary device reading`);
        if (readings[app]) assert.ok(await card.getByText(readings[app], { exact: true }).isVisible());
      }
      const colors = await tiles.evaluateAll(cards =>
        cards.map(card => getComputedStyle(card).getPropertyValue('--shortcut-color').trim()),
      );
      assert.equal(new Set(colors).size, selected.length);
      assert.ok(await tile('dreame').getByRole('meter', { name: 'סוללה' }).isVisible());
      for (const label of ['הורדת טמפרטורה', 'העלאת טמפרטורה']) {
        assert.ok(await tile('climate').getByRole('button', { name: label }).isVisible());
      }
      // Check the real mixed layout first. Then establish the tall-card fixture
      // dimensions that the old packing test supplied through frame messages.
      // Only content minimum heights are controlled, never the grid, tracks,
      // measured spans, reorder engine or the native controls themselves.
      async function assertNoOverlap() {
        await page.waitForFunction(() => {
          const cards = [...document.querySelectorAll('.home-shortcut-grid > article')];
          return cards.every(
            card =>
              Number(card.style.getPropertyValue('--shortcut-rows')) ===
              Math.ceil((card.getBoundingClientRect().height + 12) / 8),
          );
        });
        const boxes = await tiles.evaluateAll(cards => cards.map(card => card.getBoundingClientRect().toJSON()));
        assert.equal(boxes.length, selected.length);
        for (let i = 0; i < boxes.length; i++)
          for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i],
              b = boxes[j];
            assert.ok(
              a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1,
              `cards ${i} and ${j} overlap`,
            );
          }
      }
      await assertNoOverlap();
      await page.addStyleTag({
        content:
          '.home-shortcut[data-app="aircare"] .native-shortcut { min-height: 330px; } .home-shortcut[data-app="climate"] .native-shortcut { min-height: 240px; }',
      });
      await assertNoOverlap();
      const camera = await tile('camera').boundingBox(),
        vacuum = await tile('dreame').boundingBox(),
        purifier = await tile('aircare').boundingBox();
      assert.ok(Math.abs(camera.x - vacuum.x) < 2, 'small cards stack in the same column');
      assert.ok(
        vacuum.y >= camera.y + camera.height && vacuum.y < purifier.y + purifier.height,
        'no empty full-height row',
      );
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal(await page.getByRole('button', { name: 'סידור קיצורים' }).count(), 0);
      assert.equal(await page.locator('.home-shortcut-grip').count(), 0);
      const handle = tile('dreame').locator('header > span');
      const embeddedControl = tile('camera').frameLocator('iframe').getByRole('button', { name: 'Fixture' });
      await embeddedControl.click();
      assert.equal(await embeddedControl.getAttribute('data-clicked'), '1');
      const airPath = '/api/v1/shortcuts/aircare/386af412';
      const airEndpoint = components.hub.origin + airPath;
      async function airPower(value) {
        const button = tile('aircare').getByRole('button', { name: value ? 'הפעלה' : 'כיבוי', exact: true });
        const next = tile('aircare').getByRole('button', { name: value ? 'כיבוי' : 'הפעלה', exact: true });
        const count = writes.length;
        const [response] = await Promise.all([
          page.waitForResponse(response => response.url() === airEndpoint && response.request().method() === 'POST'),
          button.click(),
        ]);
        assert.equal(response.status(), 200);
        assert.equal((await response.json()).outcome.state, 'verified');
        await next.waitFor();
        assert.equal(await next.getAttribute('aria-pressed'), String(value));
        assert.deepEqual(writes.slice(count), [{ path: airPath, method: 'POST', body: { field: 'power', value } }]);
        const observation = await page.request.get(airEndpoint, { headers: { 'X-HomeHub-Client': 'shortcut' } });
        assert.equal(observation.status(), 200);
        assert.equal((await observation.json()).devices.find(device => device.id === '386af412').values.power, value);
        assert.equal(
          await page.locator('.home-shortcut.dragging').count(),
          0,
          'native controls do not start a reorder',
        );
      }
      await airPower(false);
      const start = async () => {
        await handle.scrollIntoViewIfNeeded();
        const source = await handle.boundingBox();
        await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
        await page.mouse.down();
        return source;
      };
      await start();
      await page.mouse.up(); // Ordinary click must not enter reorder mode.
      assert.equal(await page.locator('.home-shortcut.dragging').count(), 0);
      const source = await start();
      await page.mouse.move(source.x + source.width / 2 - 20, source.y + source.height / 2);
      await page.waitForTimeout(450); // Movement before the hold cancels it.
      await page.mouse.up();
      assert.equal(await page.locator('.home-shortcut.dragging').count(), 0);
      async function assertFramePointers(disabled) {
        for (const app of Object.keys(heights)) {
          assert.equal(
            await tile(app)
              .locator('iframe')
              .evaluate(frame => getComputedStyle(frame).pointerEvents === 'none'),
            disabled,
            app,
          );
        }
      }
      async function beginDrag() {
        await start();
        await page.locator('.home-shortcut[data-app="dreame"].dragging').waitFor();
        await assertFramePointers(true);
        const target = await tile('aircare').boundingBox();
        await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
        await page.locator('.home-shortcut[data-app="aircare"].reorder-target').waitFor();
        assert.deepEqual(await keys(), initial); // No repacking or frame movement during the hold.
      }
      await beginDrag();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.deepEqual(await keys(), initial);
      assert.equal(await page.locator('.home-shortcut-drag-preview, .home-shortcut-indicator').count(), 0);
      await assertFramePointers(false);
      assert.equal(writes.length, 1, 'cancelled drag cannot dispatch native commands');
      await embeddedControl.click();
      assert.equal(await embeddedControl.getAttribute('data-clicked'), '2');
      await airPower(true); // Restore the shared DEV fixture and prove native controls recover.
      await beginDrag();
      await page.mouse.up();
      const moved = [initial[3], ...initial.slice(0, 3), ...initial.slice(4)];
      await page.waitForFunction(
        expected =>
          JSON.stringify([...document.querySelectorAll('.home-shortcut')].map(card => card.dataset.id)) ===
          JSON.stringify(expected),
        moved,
      );
      assert.deepEqual(await keys(), moved);
      await assertFramePointers(false);
      await handle.focus();
      await handle.press('Alt+ArrowDown');
      const keyboard = [initial[0], initial[3], initial[1], initial[2], ...initial.slice(4)];
      await page.waitForFunction(
        expected =>
          JSON.stringify([...document.querySelectorAll('.home-shortcut')].map(card => card.dataset.id)) ===
          JSON.stringify(expected),
        keyboard,
      );
      assert.deepEqual(await keys(), keyboard);
      assert.equal(await handle.evaluate(node => document.activeElement === node), true);
      assert.equal(writes.length, 2, 'reordering must not dispatch native commands');
      assert.deepEqual(
        await page.evaluate(() => window.shortcutResizeErrors),
        [],
        'changing shortcut heights must not start a ResizeObserver loop',
      );
      await page.reload();
      await waitForCards();
      assert.deepEqual(await keys(), keyboard);
      assert.equal(writes.length, 2, 'reloading must not replay native commands');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => {
        const cards = [...document.querySelectorAll('.home-shortcut')];
        return (
          cards.length === 6 &&
          cards.every(
            (card, index) =>
              !index || card.getBoundingClientRect().top >= cards[index - 1].getBoundingClientRect().bottom,
          )
        );
      });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const dreamePath = '/api/v1/shortcuts/dreame/' + dreameShortcutFixtureId;
      const dreameEndpoint = components.hub.origin + dreamePath;
      const robot = tile('dreame');
      const command = name => robot.getByRole('button', { name, exact: true });
      const attempts = new Set();
      for (const [name, kind, phase] of [
        ['התחל ניקיון', 'start', 'מנקה'],
        ['השהה ניקיון', 'pause', 'ניקיון מושהה'],
        ['המשך ניקיון', 'resume', 'מנקה'],
        ['עצירה וביטול', 'stop', 'ממתין'],
        ['חזרה לעמדה', 'dock', 'בעמדת העגינה'],
      ]) {
        const count = writes.length;
        const [response] = await Promise.all([
          page.waitForResponse(response => response.url() === dreameEndpoint && response.request().method() === 'POST'),
          command(name).click(),
        ]);
        assert.equal(response.status(), 200);
        assert.equal(writes.length, count + 1);
        const { id, issuedAt } = writes[count].body;
        assert.ok(!attempts.has(id) && Number.isSafeInteger(issuedAt));
        attempts.add(id);
        assert.deepEqual(writes[count], { path: dreamePath, method: 'POST', body: { id, issuedAt, kind } });
        assert.deepEqual(await response.json(), { id, status: 'verified' });
        await robot.getByText(phase, { exact: true }).waitFor();
      }
      assert.equal(await command('עצירה וביטול').count(), 0);
      const climatePath = '/api/v1/shortcuts/climate/demo-climate';
      const thermostat = tile('climate');
      for (const [name, temperature] of [
        ['העלאת טמפרטורה', 25],
        ['הורדת טמפרטורה', 24],
      ]) {
        const count = writes.length;
        const [response] = await Promise.all([
          page.waitForResponse(
            response => new URL(response.url()).pathname === climatePath && response.request().method() === 'POST',
          ),
          thermostat.getByRole('button', { name }).click(),
        ]);
        assert.equal(response.status(), 200);
        assert.deepEqual(writes.slice(count), [
          { path: climatePath, method: 'POST', body: { field: 'temperature', value: temperature } },
        ]);
        await thermostat.locator('.shortcut-reading-value').getByText(String(temperature), { exact: true }).waitFor();
      }
      assert.deepEqual(
        await page.evaluate(() => window.shortcutResizeErrors),
        [],
        'mobile layout and changing controls must settle without a ResizeObserver loop',
      );
    });

    await t.test(
      'The native Camera shortcut plays on demand and tears down the stream when the page is hidden',
      async t => {
        const page = await browser.newPage({ viewport: { width: 1100, height: 1080 } });
        t.after(() => page.close());
        const cameraId = '1'.padStart(24, '0');
        await page.addInitScript(
          ({ origin, cameraId, port }) => {
            if (location.origin === origin)
              document.cookie = `homehub_shortcuts_v1_${port}=${encodeURIComponent(JSON.stringify([cameraId]))}; Path=/; SameSite=Strict`;
          },
          { origin: components.hub.origin, port: components.camera.port, cameraId },
        );
        await installMockLiveTransport(page, '', undefined, true);
        await page.goto(components.hub.origin);
        const card = page.locator('.home-shortcut[data-app=camera]');
        await card.locator('.camera-shortcut-stage .app-art').waitFor();
        await card.getByRole('heading', { name: 'כניסה לדוגמה', exact: true }).waitFor();
        assert.equal(await card.locator('iframe').count(), 0);
        assert.equal(await card.locator('video').count(), 0);
        await card.getByRole('button', { name: 'נגן', exact: true }).click();
        await card.getByText('בשידור חי', { exact: true }).waitFor();
        const [session] = await page.evaluate(() =>
          window.fixtureSessions.map(({ path, direct }) => ({ path, direct })),
        );
        const url = new URL(session.path, page.url());
        assert.equal(url.pathname, '/api/v1/shortcuts/camera/' + cameraId + '/stream');
        assert.equal(url.searchParams.get('camera'), cameraId);
        assert.equal(url.searchParams.get('mode'), 'go2rtc');
        assert.equal(session.direct, false);
        const video = card.locator('video');
        const picture = card.locator('.camera-shortcut-stage');
        const pause = card.getByRole('button', { name: 'השהה', exact: true });
        assert.equal(await video.evaluate(node => node.muted), true);
        const initialVideo = await video.elementHandle();
        await page.evaluate(() => {
          HTMLElement.prototype.requestFullscreen = () => Promise.reject(new Error('fixture denial'));
        });
        await picture.dblclick({ position: { x: 65, y: 80 } });
        await card.locator('.viewer-fullscreen-fallback').waitFor();
        assert.equal(await video.evaluate((node, prior) => prior === node, initialVideo), true);
        assert.equal(await page.evaluate(() => window.fixtureSessions.length), 1);
        await card.getByRole('button', { name: 'הפעל שמע', exact: true }).click();
        assert.equal(await video.evaluate(node => node.muted), false);
        await page.keyboard.press('Escape');
        await card.locator('.viewer-fullscreen-fallback').waitFor({ state: 'detached' });
        assert.equal(
          await card.getByRole('button', { name: 'מסך מלא' }).evaluate(button => button === document.activeElement),
          true,
        );
        assert.equal(await video.evaluate((node, prior) => prior === node && !node.muted, initialVideo), true);
        await page.evaluate(() => document.activeElement?.blur());
        await picture.hover({ position: { x: 65, y: 80 } });
        await page.waitForFunction(() =>
          document.querySelector('.camera-shortcut-stage').classList.contains('playback-active'),
        );
        await page.waitForFunction(() => {
          const playback = document.querySelector('.camera-shortcut-stage .playback');
          return (
            playback &&
            getComputedStyle(playback).opacity === '0' &&
            getComputedStyle(playback.querySelector('button')).pointerEvents === 'none'
          );
        });
        await picture.hover({ position: { x: 70, y: 84 } });
        await page.waitForFunction(
          () => getComputedStyle(document.querySelector('.camera-shortcut-stage .playback')).opacity === '1',
        );
        await pause.click();
        await video.waitFor({ state: 'detached' });
        await card.getByRole('button', { name: 'נגן', exact: true }).click();
        await card.getByText('בשידור חי', { exact: true }).waitFor();
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        await video.waitFor({ state: 'detached' });
        assert.deepEqual(await page.evaluate(() => window.fixtureSessions.map(({ closed }) => closed)), [true, true]);
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
        await card.getByRole('button', { name: 'נגן', exact: true }).waitFor();
        assert.equal(await video.count(), 0);
        const controls = [];
        let loseMove = false;
        await page.route(components.hub.origin + '/api/v1/shortcuts/camera/' + cameraId, async route => {
          if (route.request().method() === 'POST') {
            controls.push(route.request().postDataJSON());
            if (loseMove && controls.at(-1).kind === 'step') return route.fulfill({ status: 503 });
            return route.fulfill({ json: { sent: true } });
          }
          const response = await route.fetch();
          const { camera } = await response.json();
          return route.fulfill({ json: { camera: { ...camera, direct: true, move: true, qualities: true } } });
        });
        await page.reload();
        assert.equal(await card.getByRole('combobox', { name: 'מנוע שידור' }).count(), 0);
        await card.getByRole('button', { name: 'נגן', exact: true }).click();
        await card.getByText('בשידור חי', { exact: true }).waitFor();
        const original = await video.elementHandle();
        const move = card.getByRole('button', { name: 'הזזה למעלה', exact: true });
        assert.match(
          await card.getByRole('button', { name: 'הזזה שמאלה' }).locator('use').getAttribute('href'),
          /#arrow$/,
        );
        await move.press('ArrowUp');
        const quality = card.getByRole('button', { name: 'איכות וידאו: אוטומטית' });
        await quality.click();
        await card.getByRole('button', { name: /איכות גבוהה/ }).click();
        await card.getByRole('button', { name: 'איכות וידאו: איכות גבוהה' }).waitFor();
        const native = new URL(await page.evaluate(() => window.fixtureSessions[0].path), page.url());
        assert.equal(native.searchParams.get('mode'), 'xiaomi');
        const owner = native.searchParams.get('view'),
          tab = native.searchParams.get('tab');
        assert.ok(owner && tab);
        assert.deepEqual(controls, [
          { id: cameraId, owner, kind: 'step', direction: 'up' },
          { id: cameraId, owner, tab, kind: 'quality', quality: 'high' },
        ]);
        assert.equal(await video.evaluate((node, before) => node === before, original), true);
        assert.equal(await card.locator('.ptz-status').textContent(), '');
        loseMove = true;
        await move.press('ArrowUp');
        await card.getByText('תוצאת פקודת התנועה אינה ידועה.').waitFor();
        await card.getByText('תוצאת פקודת התנועה אינה ידועה.').waitFor({ state: 'hidden' });
        assert.equal(controls.length, 3);
        await page.evaluate(() => window.fixtureSessions[0].fail('format'));
        await card.getByRole('button', { name: 'תצוגת תאימות' }).click();
        const frame = card.frameLocator('iframe');
        const shown = frame.locator('.camera-card');
        await shown.first().waitFor();
        assert.equal(await shown.count(), 1);
        assert.equal(await shown.first().getAttribute('data-id'), cameraId);
      },
    );

    await t.test('Ordinary application links and browser history work with reduced motion', async t => {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      t.after(() => page.close());
      await page.goto(components.hub.origin);
      for (const [id, component] of Object.entries(components)) {
        if (id === 'hub') continue;
        await page.locator('#home-apps [data-app="' + id + '"]').click();
        await page.waitForURL(component.origin + component.page);
        if (id === 'camera') {
          await page.getByRole('link', { name: 'הקלטות', exact: true }).click();
          await page.waitForURL('**/cameras/recordings/');
          await page.getByRole('link', { name: 'מצלמות', exact: true }).click();
          await page.waitForURL('**/cameras/');
        }
        await page.locator('a.home-link, a.brand-mark').first().click();
        await page.waitForURL(components.hub.origin + '/');
      }
      await page.getByRole('link', { name: 'ניהול מערכת' }).click();
      await page.goBack();
      await page.waitForURL(components.hub.origin + '/');
      await page.goForward();
      await page.waitForURL(components.hub.origin + '/manage/');
      await page.reload();
      assert.equal(await page.locator('#services article').count(), 7);
    });

    await t.test('Hub navigation at 390px preserves horizontal bounds during motion and history', async t => {
      for (const reducedMotion of ['no-preference', 'reduce']) {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion });
        t.after(() => page.close());
        await page.addInitScript(() => {
          window.navigationFrames = [];
          addEventListener('pagereveal', () => {
            const started = performance.now();
            const sample = time => {
              const root = document.documentElement;
              window.navigationFrames.push({
                width: root.getBoundingClientRect().width,
                scroll: root.scrollWidth,
              });
              if (time - started < 210) requestAnimationFrame(sample);
              else window.navigationFramesComplete = true;
            };
            requestAnimationFrame(sample);
          });
        });
        await page.goto(components.hub.origin);
        await page.getByRole('link', { name: 'ניהול מערכת' }).click();
        await page.waitForFunction(() => window.navigationFramesComplete);
        const frames = await page.evaluate(() => window.navigationFrames);
        assert.ok(frames.length > 1);
        assert.ok(
          frames.every(({ scroll, width }) => scroll <= Math.ceil(width)),
          'Horizontal overflow during navigation (' + reducedMotion + '): ' + JSON.stringify(frames),
        );
        const animation = await page
          .locator('.system-header h1')
          .evaluate(title => getComputedStyle(title).animationName);
        assert.equal(animation, reducedMotion === 'reduce' ? 'none' : 'homehub-page-entry');
        await page.goBack();
        await page.getByRole('link', { name: 'ניהול מערכת' }).waitFor();
        await page.goForward();
        await page.getByRole('heading', { name: 'ניהול מערכת' }).waitFor();
        await page.close();
      }
    });

    await t.test('Ten idle camera visits do not open a stream or issue a command', async t => {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      t.after(() => page.close());
      const attempts = [];
      page.on('websocket', socket => {
        if (new URL(socket.url()).pathname === '/stream') attempts.push('/stream');
      });
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin === components.camera.origin && url.pathname.startsWith('/api/') && request.method() !== 'GET')
          attempts.push(request.method() + ' ' + url.pathname);
      });
      await page.goto(components.hub.origin);
      for (let visit = 0; visit < 10; visit++) {
        await page.locator('#home-apps [data-app="camera"]').click();
        await page.locator('#camera-grid .camera-card:not([data-catalog-pending])').first().waitFor();
        await page.getByRole('link', { name: 'דף הבית' }).click();
        await page.waitForURL(components.hub.origin + '/');
      }
      assert.deepEqual(attempts, []);
    });
  },
);

// A provider/browser can insert its own frame, with its own layout. HomeHub
// must never resize it when the local gateway goes full viewport.
test(
  'Camera shortcut confirms power, releases the microphone, saves recording and returns from the archive',
  { timeout: 60000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const ids = ['hub', 'camera'];
    for (const id of ids) {
      const server = await startComponent(components[id], ids);
      t.after(() => server.close());
    }
    const page = await browser.newPage({ viewport: { width: 1080, height: 940 } });
    page.setDefaultTimeout(10000);
    t.after(() => page.close());
    const id = '1'.padStart(24, '0'),
      group = 'fixture-group';
    const receipt = '4aeda77d-b818-4e22-8edf-d594e21a07c1';
    const endpoint = components.hub.origin + '/api/v1/shortcuts/camera/' + id;
    const writes = [],
      talk = [],
      recordings = [];
    let on = true;
    await page.addInitScript(
      ({ origin, port, id }) => {
        if (location.origin !== origin) return;
        document.cookie =
          'homehub_shortcuts_v1_' + port + '=' + encodeURIComponent(JSON.stringify([id])) + '; Path=/; SameSite=Strict';
        window.captureStops = 0;
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
          value: async () => {
            const context = new AudioContext({ sampleRate: 48000 });
            const destination = context.createMediaStreamDestination();
            const source = context.createConstantSource();
            source.offset.value = 0.01;
            source.connect(destination);
            source.start();
            const track = destination.stream.getAudioTracks()[0];
            const stop = track.stop.bind(track);
            track.stop = () => {
              if (track.readyState === 'ended') return;
              window.captureStops++;
              stop();
              source.stop();
              void context.close().catch(() => {});
            };
            await context.resume();
            return destination.stream;
          },
        });
      },
      { origin: components.hub.origin, port: components.camera.port, id },
    );
    await installMockLiveTransport(page, '', { generation: receipt, audio: true }, true);
    await page.route(endpoint, route =>
      route.fulfill({
        json: {
          camera: {
            id,
            layoutId: id,
            name: 'מצלמת בדיקה',
            group,
            direct: true,
            go2rtc: false,
            freshness: 'current',
            power: on ? 'allowed' : 'off',
            powerControl: true,
            move: false,
            shared: false,
            qualities: false,
            recordings: true,
            talk: true,
            liveRecording: true,
            go2rtcRecording: false,
            archiveRecording: false,
          },
        },
      }),
    );
    await page.route(endpoint + '/power', route => {
      const value = route.request().postDataJSON();
      if (value.kind === 'change') {
        writes.push(value);
        on = value.on;
      }
      return route.fulfill({ json: { on, verifiedAt: new Date().toISOString() } });
    });
    await page.route(endpoint + '/talk', route => {
      talk.push(route.request().postDataJSON().action);
      return route.fulfill({ json: { accepted: true } });
    });
    await page.route(endpoint + '/recording', route => {
      const data = route.request().postDataJSON();
      recordings.push(data);
      if (data.action === 'ticket') return route.fulfill({ json: { ticket: receipt } });
      return route.fulfill({
        json: {
          id: data.id,
          audio: true,
          state: data.action === 'stop' ? 'ready' : 'recording',
          ...(data.action === 'stop' && { filename: 'fixture.mp4' }),
        },
      });
    });
    await page.route(endpoint + '/recording/download/' + receipt, route =>
      route.fulfill({
        body: 'fixture',
        contentType: 'video/mp4',
        headers: { 'Content-Disposition': 'attachment; filename="fixture.mp4"' },
      }),
    );
    const date = '2026-11-24',
      start = Date.parse(date + 'T10:00:00+02:00') / 1000;
    const archiveFile = await readFile(new URL('fixtures/archive-av-red.mp4', import.meta.url));
    await page.route(endpoint + '/archive/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/session')) return route.fulfill({ contentType: 'text/plain', body: '' });
      if (url.pathname.endsWith('/catalog')) {
        assert.equal(url.searchParams.get('date'), date);
        return route.fulfill({
          json: { date, days: [date], clips: [{ start, duration: 4 }], catalogStatus: 'complete' },
        });
      }
      assert.ok(url.pathname.endsWith('/' + start));
      return route.fulfill({ contentType: 'video/mp4', body: archiveFile });
    });
    await page.goto(components.hub.origin);
    const card = page.locator('.home-shortcut[data-app=camera]');
    await card.getByRole('heading', { name: 'מצלמת בדיקה' }).waitFor();
    assert.equal(await card.getByRole('checkbox', { name: 'הקלטת שמע' }).count(), 0);
    const power = card.getByRole('button', { name: 'מתח', exact: true });
    const dialog = card.getByRole('dialog', { name: 'שינוי מצב המתח' });
    const live = card.locator('.camera-shortcut-video video');
    const play = card.getByRole('button', { name: 'נגן', exact: true });
    const picture = card.locator('.camera-shortcut-stage');
    async function clickControl(button) {
      await picture.hover({ position: { x: 70, y: 80 } });
      await picture.hover({ position: { x: 74, y: 83 } });
      await button.click({ timeout: 5000 });
    }
    await play.click();
    await card.getByText('בשידור חי', { exact: true }).waitFor();
    await clickControl(power);
    await dialog.getByRole('button', { name: 'ביטול' }).click();
    assert.equal(writes.length, 0);
    assert.equal(await live.count(), 1);
    await clickControl(power);
    await dialog.getByRole('button', { name: 'אישור' }).click();
    await card.getByText('כיבוי המצלמה אומת').waitFor();
    await live.waitFor({ state: 'detached' });
    await clickControl(power);
    await dialog.getByRole('button', { name: 'אישור' }).click();
    await play.click();
    await card.getByText('בשידור חי', { exact: true }).waitFor();
    assert.deepEqual(
      writes.map(value => [value.on, value.expected]),
      [
        [false, true],
        [true, false],
      ],
    );
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForFunction(() => {
      const stage = document.querySelector('.camera-shortcut-stage');
      const top = stage.querySelector('.tile-corners').getBoundingClientRect();
      const bottom = stage.querySelector('.tile-stack').getBoundingClientRect();
      const picture = stage.getBoundingClientRect();
      return picture.width < 365 && top.bottom <= bottom.top;
    });
    await Promise.all([
      page.waitForResponse(
        response => response.url() === endpoint + '/talk' && response.request().postDataJSON().action === 'frames',
      ),
      clickControl(card.getByRole('button', { name: 'פתח דיבור דו־צדדי' })),
    ]);
    await clickControl(card.getByRole('button', { name: 'סגור דיבור דו־צדדי' }));
    await card.getByRole('button', { name: 'פתח דיבור דו־צדדי' }).waitFor();
    assert.equal(talk.filter(action => action === 'stop').length, 1);
    assert.equal(await page.evaluate(() => window.captureStops), 1);
    await clickControl(card.getByRole('button', { name: 'הקלט שידור חי' }));
    await card.getByText('מקליט', { exact: true }).waitFor();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      clickControl(card.getByRole('button', { name: 'עצור הקלטה' })),
    ]).catch(async error => {
      t.diagnostic(
        JSON.stringify({
          actions: recordings.map(item => item.action),
          status: await card.locator('.live-recording-status').textContent(),
        }),
      );
      throw error;
    });
    assert.equal(download.suggestedFilename(), 'fixture.mp4');
    assert.equal(recordings.filter(data => data.action === 'start').length, 1);
    assert.ok(recordings.every(data => data.id === recordings[0].id && data.generation === receipt));
    await clickControl(card.getByRole('button', { name: 'ארכיון', exact: true }));
    const archive = card.getByRole('region', { name: 'הקלטות מכרטיס זיכרון' });
    await live.waitFor({ state: 'detached' });
    await archive.getByLabel('תאריך').fill(date);
    await archive.getByRole('button', { name: 'טען הקלטות' }).click();
    await archive.getByLabel('תחילת הקטע').selectOption(String(start));
    await page.waitForFunction(() => document.querySelector('.camera-shortcut-archive video').currentTime > 0);
    await archive.getByRole('button', { name: 'חזרה לשידור חי' }).click();
    await archive.waitFor({ state: 'detached' });
    await card.getByText('בשידור חי', { exact: true }).waitFor();
    assert.equal(await card.locator('iframe').count(), 0);
  },
);

test('Cloud shell full-screen layout is isolated from independently inserted frames', { timeout: 30000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const html = await readFile(new URL('../cloud-web/index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../cloud-web/site.css', import.meta.url), 'utf8');
  for (const viewport of [
    { width: 1200, height: 800 },
    { width: 390, height: 844 },
    { width: 360, height: 740 },
    { width: 1920, height: 1080 },
  ]) {
    // A dark system preference does not change the shell: it is light, like every application by default.
    const page = await browser.newPage({ viewport, colorScheme: 'dark' });
    try {
      // Test the actual static shell without any external network requests or
      // real provider code. The separate gateway readiness test covers JS.
      await page.setContent(html.replace(/<link\b[^>]*>/g, '').replace(/<script\b[^>]*><\/script>/g, ''));
      await page.addStyleTag({ content: css });
      await page.evaluate(() => {
        const external = document.createElement('iframe');
        external.id = 'fixture-external-toolbar';
        external.style.cssText = 'position:absolute;right:0;top:20px;';
        external.width = '40';
        external.height = '90';
        document.body.append(external);
      });
      const dimensions = id =>
        page.locator(id).evaluate(e => {
          const rect = e.getBoundingClientRect();
          return { width: rect.width, height: rect.height, position: getComputedStyle(e).position };
        });
      const toolbar = await dimensions('#fixture-external-toolbar');
      assert.ok(toolbar.width < 100 && toolbar.height < 150, 'External frame must keep its own dimensions');
      assert.equal(toolbar.position, 'absolute');
      assert.equal(
        await page.locator('#homehub-shell').evaluate(e => getComputedStyle(e).backgroundColor),
        'rgb(245, 243, 238)',
      );
      // Until site.js decides, only the opening screen shows. If it never runs, the welcome
      // appears after 4 seconds, through a CSS animation (the CSP allows no inline script).
      const shown = id => page.locator(id).evaluate(e => e.checkVisibility({ visibilityProperty: true }));
      assert.deepEqual(
        [await shown('#starting'), await shown('#welcome'), await shown('#connect')],
        [true, false, false],
      );
      await page.evaluate(() => {
        for (const animation of document.getAnimations()) animation.currentTime = 3900;
      });
      assert.deepEqual([await shown('#starting'), await shown('#welcome')], [true, false]);
      await page.evaluate(() => {
        for (const animation of document.getAnimations()) animation.currentTime = 4000;
      });
      assert.deepEqual(
        [await shown('#starting'), await shown('#welcome'), await shown('#connect')],
        [false, true, true],
      );
      assert.equal(await page.locator('#gateway').isHidden(), true);
      await page.evaluate(() => {
        document.querySelector('#homehub-shell').dataset.phase = 'connected';
        document.querySelector('#gateway').hidden = false;
        document.querySelector('#connection-header').hidden = true;
        document.querySelector('#welcome').hidden = true;
      });
      assert.deepEqual(await dimensions('#gateway'), { ...viewport, position: 'fixed' });
      assert.deepEqual(await dimensions('#fixture-external-toolbar'), toolbar);
      assert.equal(await page.locator('#connection-header').isHidden(), true);
      // The path badge stays a small control in the bottom inline-start (right, in Hebrew) corner, above the gateway.
      await page.evaluate(() => {
        document.querySelector('#path-label').textContent = 'מרחוק';
        document.querySelector('#path-badge').hidden = false;
      });
      const badge = () =>
        page.locator('#path-badge').evaluate(e => {
          const rect = e.getBoundingClientRect();
          const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          return {
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            onTop: e.contains(top),
            position: getComputedStyle(e).position,
          };
        });
      const open = await badge();
      assert.equal(open.position, 'fixed');
      assert.equal(open.onTop, true);
      assert.ok(open.height >= 44 && open.height < 60 && open.width < 160, JSON.stringify(open));
      assert.ok(viewport.width - open.right <= 16 && viewport.height - open.bottom <= 16, JSON.stringify(open));
      await page.evaluate(() => document.querySelector('#path-badge').setAttribute('data-collapsed', ''));
      const collapsed = await badge();
      assert.ok(collapsed.width <= 46 && collapsed.height <= 46 && collapsed.onTop, JSON.stringify(collapsed));
      await page.evaluate(() => {
        document.querySelector('#path-menu').hidden = false;
        document.querySelector('#lost-banner').hidden = false;
      });
      const panel = await page.locator('#path-menu').evaluate(e => e.getBoundingClientRect().toJSON());
      assert.ok(panel.left >= 0 && panel.right <= viewport.width && panel.top >= 0, JSON.stringify(panel));
      const banner = await page.locator('#lost-banner').evaluate(e => e.getBoundingClientRect().toJSON());
      assert.ok(
        banner.right <= collapsed.left || banner.right <= viewport.width - 60,
        'the banner leaves the badge free',
      );
      assert.deepEqual(await dimensions('#fixture-external-toolbar'), toolbar);
      assert.deepEqual(await dimensions('#gateway'), { ...viewport, position: 'fixed' });
    } finally {
      await page.close();
    }
  }
});

test(
  'The built Cloud shell discards stale frame messages and opens only the current gateway',
  { timeout: 30000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const folder = await testWorkspace(t, 'cloud-frame');
    const config = join(folder, 'config.json');
    const cloudOrigin = 'https://home.example.test';
    const gatewayOrigin = 'https://home-lan.example.test:38739';
    await writeFile(
      config,
      JSON.stringify({
        cloudOrigin,
        gateways: { local: gatewayOrigin, remote: 'https://home-remote.example.test:38739' },
      }),
    );
    const publicFolder = await buildCloudWeb(config, folder);
    const headers = Object.fromEntries(
      (await readFile(join(publicFolder, '_headers'), 'utf8'))
        .trimEnd()
        .split('\n')
        .slice(1)
        .map(line =>
          line
            .trim()
            .match(/^([^:]+): (.*)$/)
            .slice(1),
        ),
    );
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(6500);
    const sandboxWarnings = [];
    page.on('console', message => {
      if (message.text().includes('can escape its sandboxing')) sandboxWarnings.push(message.text());
    });
    let loads = 0;
    await page.route(cloudOrigin + '/**', route => {
      const path = new URL(route.request().url()).pathname;
      const names = {
        '/': 'index.html',
        '/site.css': 'site.css',
        '/site.js': 'site.js',
        '/site-config.js': 'site-config.js',
        '/favicon.svg': 'favicon.svg',
      };
      const assets = names[path];
      return assets ? route.fulfill({ path: join(publicFolder, assets), headers }) : route.abort();
    });
    let probes = 0;
    await page.route(gatewayOrigin + '/homehub-probe', route => {
      probes++;
      assert.equal(route.request().headers().origin, cloudOrigin);
      return route.fulfill({
        contentType: 'application/json',
        body: '{"homehub":1,"path":"local"}',
        headers: { 'Access-Control-Allow-Origin': cloudOrigin, Vary: 'Origin' },
      });
    });
    await page.route('https://home-remote.example.test:38739/**', route => route.abort());
    await page.route(gatewayOrigin + '/', async route => {
      loads++;
      await route.fulfill({
        contentType: 'text/html',
        body: '<h1>שער מקומי</h1>',
        headers: { 'Content-Security-Policy': 'frame-ancestors ' + cloudOrigin },
      });
    });
    await page.goto(cloudOrigin);
    const iframe = page.locator('#gateway');
    const connect = page.locator('#connect');
    await page.getByRole('button', { name: 'התחברות לבית' }).waitFor();
    assert.equal(await iframe.getAttribute('src'), null);
    assert.equal(await page.locator('iframe').count(), 0, 'No inherited about:blank gateway browsing context');
    assert.equal(loads, 0);
    await connect.click();
    await page.waitForFunction(
      origin => [...document.querySelectorAll('iframe')].some(frame => frame.src === origin + '/'),
      gatewayOrigin,
    );
    await page.frameLocator('#gateway').locator('h1').waitFor({ state: 'attached' });
    await page.evaluate(() => {
      window.oldGateway = document.querySelector('#gateway').contentWindow;
    });
    await connect.click();
    await page.getByRole('button', { name: 'התחברות לבית' }).waitFor();
    await connect.click();
    // The frame is created after the probe answers, not by the click itself.
    await page.waitForFunction(origin => document.querySelector('#gateway').src === origin + '/', gatewayOrigin);
    await page.evaluate(
      origin =>
        window.dispatchEvent(
          new MessageEvent('message', {
            origin,
            source: window.oldGateway,
            data: { type: 'homehub:gateway-ready', version: 1 },
          }),
        ),
      gatewayOrigin,
    );
    assert.equal(await iframe.isHidden(), true);
    const current = await (await iframe.elementHandle()).contentFrame();
    await current.waitForURL(gatewayOrigin + '/');
    await current.evaluate(
      origin => parent.postMessage({ type: 'homehub:gateway-ready', version: 1, path: 'local' }, origin),
      cloudOrigin,
    );
    await iframe.waitFor();
    assert.equal(await connect.isHidden(), true);
    assert.equal(loads, 2);
    assert.equal(probes, 2);
    assert.equal(await page.locator('#path-label').textContent(), 'מקומי');
    assert.equal(await page.locator('#path-badge').isVisible(), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('homehub.connectedOnce')), 'local');
    await page.locator('#path-badge').click();
    assert.equal(await page.getByRole('menuitem', { name: 'מעבר לחיבור מרחוק' }).isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#path-menu').isHidden(), true);
    assert.match(await iframe.getAttribute('allow'), /microphone https:\/\/home-lan\.example\.test:38739/);
    assert.doesNotMatch(await iframe.getAttribute('sandbox'), /allow-top-navigation/);
    assert.deepEqual(sandboxWarnings, [], 'Do not instantiate a same-origin sandbox with script and origin privileges');
    assert.equal(await page.locator('input').count(), 0);
  },
);

test('Cloud shell without scripts shows the welcome and its explanation at once', { timeout: 30000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const cloudOrigin = 'https://home.example.test';
  const files = { '/': ['index.html', 'text/html'], '/site.css': ['site.css', 'text/css'] };
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.route(cloudOrigin + '/**', async route => {
    const [name, contentType] = files[new URL(route.request().url()).pathname] ?? [];
    if (!name) return route.abort();
    return route.fulfill({
      contentType,
      body: await readFile(new URL('../cloud-web/' + name, import.meta.url), 'utf8'),
    });
  });
  await page.goto(cloudOrigin + '/');
  // Playwright's text locators skip <noscript>, so the explanation is located by its place.
  const explanation = page.locator('#welcome noscript p');
  assert.equal(await explanation.isVisible(), true);
  assert.match(await explanation.textContent(), /יש לאפשר JavaScript/);
  assert.equal(await page.locator('#welcome').isVisible(), true);
  assert.equal(await page.locator('#starting').isVisible(), false);
});

/**
 * Opens a built Cloud shell whose gateways are served from routes. `answers` names the gateways
 * whose probe and page answer; `permissions` replaces the browser's answer for those permission
 * names; `stored` is this browser's earlier localStorage. Every data-phase of the shell, and
 * whether the welcome was ever visible, are recorded from the first frame.
 */
async function openCloudShell(t, browser, { preferredOrder, permissions = {}, stored = {}, answers = [] }) {
  const folder = await testWorkspace(t, 'cloud-shell');
  const config = join(folder, 'config.json');
  const cloudOrigin = 'https://home.example.test';
  const gateways = { local: 'https://home-lan.example.test:38739', remote: 'https://home-remote.example.test:38739' };
  await writeFile(config, JSON.stringify({ cloudOrigin, gateways, ...(preferredOrder && { preferredOrder }) }));
  const publicFolder = await buildCloudWeb(config, folder);
  const headers = Object.fromEntries(
    (await readFile(join(publicFolder, '_headers'), 'utf8'))
      .trimEnd()
      .split('\n')
      .slice(1)
      .map(line =>
        line
          .trim()
          .match(/^([^:]+): (.*)$/)
          .slice(1),
      ),
  );
  const page = await browser.newPage({ viewport: { width: 800, height: 1000 } });
  t.after(() => page.close());
  page.setDefaultTimeout(8000);
  const names = {
    '/': 'index.html',
    '/site.css': 'site.css',
    '/site.js': 'site.js',
    '/site-config.js': 'site-config.js',
    '/favicon.svg': 'favicon.svg',
  };
  await page.route(cloudOrigin + '/**', route => {
    const name = names[new URL(route.request().url()).pathname];
    return name ? route.fulfill({ path: join(publicFolder, name), headers }) : route.abort();
  });
  const probes = { local: 0, remote: 0 };
  for (const [path, origin] of Object.entries(gateways)) {
    await page.route(origin + '/**', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/homehub-probe') probes[path]++;
      // A gateway that does not answer looks like a name that does not exist.
      if (!answers.includes(path)) return route.abort('namenotresolved');
      if (pathname === '/homehub-probe') {
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ homehub: 1, path }),
          headers: { 'Access-Control-Allow-Origin': cloudOrigin, Vary: 'Origin' },
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        headers: { 'Content-Security-Policy': 'frame-ancestors ' + cloudOrigin },
        body: `<h1>${path}</h1><script>parent.postMessage({ type: 'homehub:gateway-ready', version: 1, path: '${path}' }, '${cloudOrigin}')</script>`,
      });
    });
  }
  await page.addInitScript(
    ({ permissions, stored, cloudOrigin }) => {
      if (location.origin !== cloudOrigin) return;
      for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = async descriptor =>
        Object.hasOwn(permissions, descriptor.name) ? { state: permissions[descriptor.name] } : query(descriptor);
      const record = (window.shellRecord = { phases: [], welcomeShown: false });
      new MutationObserver(changes => {
        for (const change of changes) record.phases.push(change.oldValue);
      }).observe(document, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-phase'],
        attributeOldValue: true,
      });
      const look = () => {
        if (document.getElementById('welcome')?.checkVisibility({ visibilityProperty: true }))
          record.welcomeShown = true;
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    },
    { permissions, stored, cloudOrigin },
  );
  await page.goto(cloudOrigin);
  const record = () =>
    page.evaluate(() => ({
      ...window.shellRecord,
      phases: [...window.shellRecord.phases, document.getElementById('homehub-shell').dataset.phase],
    }));
  return { page, probes, record };
}

test(
  'The built Cloud shell connects a tablet to the remote gateway by itself without showing the welcome',
  { timeout: 30000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    // The local name does not exist on a tablet, so its permission stays 'prompt'; the remote path connected before.
    const { page, probes, record } = await openCloudShell(t, browser, {
      preferredOrder: ['remote', 'local'],
      answers: ['remote'],
      permissions: { 'loopback-network': 'prompt', 'local-network': 'granted' },
      stored: { 'homehub.connectedOnce': 'remote' },
    });
    await page.locator('#gateway').waitFor();
    await page.frameLocator('#gateway').getByRole('heading', { name: 'remote' }).waitFor();
    assert.deepEqual(probes, { local: 0, remote: 1 }, 'no permission prompt is opened without a click');
    const seen = await record();
    assert.deepEqual(seen.phases, ['starting', 'connecting', 'connected']);
    assert.equal(seen.welcomeShown, false);
    assert.equal(await page.locator('#path-label').textContent(), 'מרחוק');
    const memory = JSON.parse(await page.evaluate(() => localStorage.getItem('homehub.paths')));
    assert.equal(typeof memory.remote.okAt, 'number');
  },
);

test(
  'The built Cloud shell explains a blocked path after a failed automatic connection and waits for a click on a first visit',
  { timeout: 30000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const blocked = await openCloudShell(t, browser, {
      permissions: { 'loopback-network': 'denied', 'local-network': 'granted' },
      stored: { 'homehub.connectedOnce': 'local' },
    });
    await blocked.page.locator('#status', { hasText: 'החיבור האוטומטי לא הצליח' }).waitFor();
    assert.equal(await blocked.page.getByText('הדפדפן חוסם גישה לרשת המקומית', { exact: false }).isVisible(), true);
    assert.deepEqual(blocked.probes, { local: 1, remote: 1 });
    assert.deepEqual((await blocked.record()).phases, ['starting', 'connecting', 'landing']);
    const local = blocked.page.getByRole('link', { name: 'פתיחת HomeHub המקומי במחשב זה' });
    if (process.platform === 'win32') assert.equal(await local.getAttribute('href'), 'http://127.0.0.1:38732/');
    const first = await openCloudShell(t, browser, { answers: ['local', 'remote'] });
    await first.page.getByRole('button', { name: 'התחברות לבית' }).waitFor();
    assert.deepEqual(first.probes, { local: 0, remote: 0 });
    assert.deepEqual((await first.record()).phases, ['starting', 'landing']);
  },
);

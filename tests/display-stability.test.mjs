import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components } from '../scripts/dev/config.mjs';
import { startComponent } from '../scripts/dev/server.mjs';

const screens = [
  ['hub', '/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['hub', '/manage/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['camera', '/cameras/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['camera', '/cameras/recordings/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['lighting', '/', 'homehub.theme', 'light', '#f4f7f5'],
  ['switcher', '/', 'switcher-theme', 'light', '#f3f5ed'],
  ['aircare', '/', 'aircare-theme', 'light', '#edf4f3'],
  ['climate', '/', 'climate.display-theme', 'dark', '#101c1b'],
  ['dreame', '/', 'dreame.lang', 'en', '#f5f7f4'],
];

function maximumSessionShift(entries) {
  let first = -Infinity, last = -Infinity, total = 0, maximum = 0;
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

test('Saved presentation and home links are available with application scripts held back', { timeout: 90000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const ids = [...new Set(screens.map(([id]) => id))];
  for (const id of ids) {
    const server = await startComponent(components[id], ids, {});
    t.after(() => server.close());
  }
  const report = process.env.HOMEHUB_DISPLAY_REPORT;
  if (report) await mkdir(report, { recursive: true });
  const baseline = process.env.HOMEHUB_DISPLAY_BASELINE === '1';
  for (const [id, path, key, value, color] of screens) {
    await t.test(id + path, async t => {
      const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, colorScheme: 'light' });
      t.after(() => page.close());
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(({ key, value }) => {
        localStorage.setItem(key, value);
        window.shifts = [];
        if (PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
          new PerformanceObserver(list => {
            for (const entry of list.getEntries()) window.shifts.push({
              value: entry.value, hadRecentInput: entry.hadRecentInput, startTime: entry.startTime,
              sources: entry.sources.map(source => ({
                node: source.node?.nodeName, previous: source.previousRect.toJSON(), current: source.currentRect.toJSON(),
              })),
            });
          }).observe({ type: 'layout-shift', buffered: true });
        }
      }, { key, value });
      const gate = Promise.withResolvers();
      t.after(gate.resolve);
      await page.route(url => /\/(home|manage|client|main|app)\.tsx$/.test(url.pathname), async route => {
        await gate.promise;
        await route.continue().catch(() => {});
      });
      await page.goto(components[id].origin + path, { waitUntil: 'commit' });
      await page.locator('body').waitFor({ state: 'attached' });
      const sample = () => page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const root = document.documentElement, color = getComputedStyle(root).backgroundColor;
        return {
          theme: root.dataset.theme, dir: root.dir, scheme: getComputedStyle(root).colorScheme, color,
          meta: document.querySelector('meta[name=theme-color]')?.content,
          cards: [...document.querySelectorAll('#home-apps > a')].map(card => card.getBoundingClientRect().toJSON()),
          shifts: window.shifts,
        };
      });
      const before = await sample();
      const name = id + path.replaceAll('/', '-');
      if (report) await page.screenshot({ path: join(report, name + 'early.png'), timeout: 5000 });
      gate.resolve();
      await page.waitForLoadState('domcontentloaded');
      if (id === 'hub' && path === '/') await page.getByText('פעיל', { exact: true }).first().waitFor({ timeout: 8000 });
      const after = await sample();
      const cls = maximumSessionShift(after.shifts);
      if (report) await writeFile(join(report, name + '.json'), JSON.stringify({ before, after, cls, errors }, null, 2));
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
        assert.ok(cls <= 0.05, 'Home startup CLS ' + cls);
        assert.deepEqual(errors, []);
      }
    });
  }

  await t.test('Camera imports a missing preference without replacing a choice made during transfer', { timeout: 15000 }, async t => {
    for (const chooseLight of [false, true]) {
      const page = await browser.newPage();
      t.after(() => page.close());
      const gate = Promise.withResolvers();
      const requested = Promise.withResolvers();
      t.after(gate.resolve);
      await page.route('**/camera-browser-state', async route => {
        requested.resolve();
        await gate.promise;
        await route.fulfill({ contentType: 'text/html', body: `<!doctype html><script>
          addEventListener('message', event => parent.postMessage({ type: 'homehub-camera-preferences', values: {
            'camera-hub.theme': ${JSON.stringify(chooseLight ? 'dark' : 'light')},
            'camera-hub.layout.v1': '{"columns":"3"}',
          } }, event.origin));
        </script>` });
      });
      await page.goto(components.camera.origin + '/cameras/recordings/', { waitUntil: 'domcontentloaded' });
      await requested.promise;
      assert.equal(await page.evaluate(() => localStorage.getItem('camera-hub.theme')), null);
      if (chooseLight) {
        await page.getByRole('button', { name: 'מעבר למצב בהיר' }).click();
        await page.waitForFunction(() => localStorage.getItem('camera-hub.theme') === 'light');
      }
      gate.resolve();
      await page.waitForFunction(() => localStorage.getItem('camera-hub.layout.v1') === '{"columns":"3"}');
      assert.deepEqual(await page.evaluate(() => [
        localStorage.getItem('camera-hub.theme'), document.documentElement.dataset.theme,
        document.querySelector('meta[name=theme-color]').content,
      ]), ['light', 'light', '#f5f3ee']);
      await page.close();
    }
  });

  await t.test('The early shell remains usable when storage is blocked', async t => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    t.after(() => page.close());
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
    });
    await page.goto(components.hub.origin);
    assert.equal(await page.locator('#home-apps a').count(), 6);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByRole('button', { name: 'מעבר למצב בהיר' }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    await page.getByRole('link', { name: 'ניהול מערכת' }).click();
    await page.getByRole('heading', { name: 'רכיבים' }).waitFor();
    await page.goBack();
    assert.equal(await page.locator('#home-apps a').count(), 6);
  });
});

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
      if (report) await writeFile(join(report, name + '.json'), JSON.stringify({ before, after }, null, 2));
      if (baseline) return;
      assert.equal(before.meta, color);
      if (id === 'dreame') assert.equal(before.dir, 'ltr');
      else assert.equal(before.theme, value);
      assert.equal(before.scheme, id === 'dreame' ? 'light' : value);
      if (id === 'hub' && path === '/') {
        assert.equal(before.cards.length, 6);
        assert.deepEqual(after.cards, before.cards);
      }
    });
  }
});

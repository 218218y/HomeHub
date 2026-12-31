import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components } from '../scripts/dev/config.mts';
import { startComponent } from '../scripts/dev/server.mts';
import { answerHomeRules, cameras } from './home-rules-fixture.mjs';
import { readiness, screens as first, views } from './screens.mjs';

const editor = '/#schedules?camera=' + cameras[0];
const screens = [...first, ['hub', editor, 'camera-hub.theme', 'light']];
readiness['hub' + editor] = '.plan-editor[open] .plan-fields select';
views['hub/'] = '.plan-head > button';

const desktop = { width: 1366, height: 800 };
const phone = { width: 390, height: 800 };
const rules = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const openers = 'summary, [aria-expanded="false"], [aria-haspopup]';
// Enough for the longest screen. The walk itself ends when the focus leaves the page or returns.
const maximumStops = 120;

/** Every broken rule on the page as it is now, one line for each element. */
async function violations(page) {
  // The strip that marks a development server is not part of the product.
  const { violations } = await page.evaluate(
    values => window.axe.run({ exclude: ['[role=note]'] }, { runOnly: values }),
    rules,
  );
  return violations.flatMap(({ id, help, nodes }) => nodes.map(node => `${id}: ${help} (${node.target.join(' ')})`));
}

/** Presses Tab through the whole page and returns the stops that a person could not see. */
async function hiddenStops(page) {
  const hidden = [];
  let stops = 0;
  for (; stops < maximumStops; stops++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body || element.dataset.visited) return undefined;
      element.dataset.visited = 'true';
      // Some controls mark the focus on their label or on the element next to them.
      const marked = [element, element.parentElement, element.nextElementSibling, element.closest('label')];
      const look = () =>
        marked
          .filter(Boolean)
          .map(item => {
            const { outline, boxShadow, borderColor, backgroundColor } = getComputedStyle(item);
            return [outline, boxShadow, borderColor, backgroundColor].join();
          })
          .join();
      const { left, right, top, bottom, width } = element.getBoundingClientRect();
      const onScreen = width > 0 && bottom > 0 && top < innerHeight && right > 0 && left < innerWidth;
      const focused = look();
      element.blur();
      const changed = focused !== look();
      element.focus({ preventScroll: true });
      const name = element.getAttribute('aria-label') || element.textContent.trim().slice(0, 40) || element.id;
      return { name: element.tagName.toLowerCase() + ' ' + name, onScreen, changed };
    });
    if (!stop) break;
    if (!stop.onScreen) hidden.push(stop.name + ' is outside the screen');
    if (!stop.changed) hidden.push(stop.name + ' does not show the focus');
  }
  return { stops, hidden };
}

/** The words and controls that cannot be reached without scrolling the page sideways, or that are cut. */
function outside() {
  const width = document.documentElement.clientWidth;
  const found = [];
  const scrolls = element => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement)
      if (/auto|scroll/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth + 1)
        return true;
    return false;
  };
  if (document.documentElement.scrollWidth > width + 1) found.push('the page scrolls sideways');
  for (const element of document.querySelectorAll('body *')) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const { left, right, width: wide, height } = element.getBoundingClientRect();
    // Text for a screen reader alone is kept in a dot.
    if (wide < 10 || height < 10) continue;
    const words = [...element.childNodes].some(node => node.nodeType === 3 && node.data.trim());
    if (!words && !element.matches('button, input, select, a')) continue;
    const name = element.tagName.toLowerCase() + ' ' + element.textContent.trim().slice(0, 40);
    const { overflowX, textOverflow } = getComputedStyle(element);
    if ((left < -1 || right > width + 1) && !scrolls(element)) found.push(name + ' is outside the screen');
    if (/hidden|clip/.test(overflowX) && textOverflow !== 'ellipsis' && element.scrollWidth > element.clientWidth + 2)
      found.push(name + ' is cut');
  }
  return found;
}

async function start(t) {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const ids = [...new Set(screens.map(([id]) => id))];
  for (const id of ids) {
    const server = await startComponent(components[id], ids);
    t.after(() => server.close());
  }
  return browser;
}

test('Every screen fits a narrow window and enlarged text without scrolling sideways', { timeout: 240000 }, async t => {
  const browser = await start(t);
  for (const [id, path, , , , seed = {}] of screens)
    for (const [width, size] of [
      [320, '100%'],
      [phone.width, '150%'],
    ])
      await t.test(`${id}${path} ${width}px, text ${size}`, async t => {
        const page = await browser.newPage({ viewport: { width, height: 700 }, reducedMotion: 'reduce' });
        t.after(() => page.close());
        if (id === 'hub') await answerHomeRules(page);
        await page.addInitScript(
          ([values, fontSize]) => {
            for (const [name, value] of Object.entries(values)) localStorage.setItem(name, value);
            document.addEventListener('DOMContentLoaded', () => {
              document.documentElement.style.fontSize = fontSize;
            });
          },
          [seed, size],
        );
        const show = async () => {
          await page.goto('about:blank');
          await page.goto(components[id].origin + path);
          await page
            .locator(readiness[id + path])
            .first()
            .waitFor({ timeout: 15000 });
          await page.waitForTimeout(250);
        };
        await show();
        const found = await page.evaluate(outside);
        const openers = views[id + path];
        const count = openers ? await page.locator(openers).count() : 0;
        for (let index = 0; index < count; index++) {
          await show();
          const opener = page.locator(openers).nth(index);
          if (!(await opener.isVisible()) || !(await opener.isEnabled())) continue;
          const name = await opener.evaluate(item => item.getAttribute('aria-label') || item.textContent.trim());
          await opener.click({ timeout: 3000 });
          await page.waitForTimeout(350);
          found.push(...(await page.evaluate(outside)).map(line => `after opening ${name}: ${line}`));
        }
        assert.deepEqual(found, []);
      });
});

test('Every screen can be read by a screen reader and used from the keyboard', { timeout: 420000 }, async t => {
  const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  const browser = await start(t);

  for (const [id, path, key, , , seed = {}] of screens)
    for (const [theme, viewport, thorough] of [
      ['light', desktop, true],
      ['dark', phone, true],
      ['dark', desktop, false],
      ['light', phone, false],
    ])
      await t.test(`${id}${path} ${theme} ${viewport.width}px`, async t => {
        const page = await browser.newPage({ viewport, colorScheme: theme, reducedMotion: 'reduce' });
        t.after(() => page.close());
        if (id === 'hub') await answerHomeRules(page);
        // The list holds Dreame's language in place of its theme.
        const saved = { ...seed, [id === 'dreame' ? 'dreame.theme' : key]: theme };
        await page.addInitScript(values => {
          for (const [name, value] of Object.entries(values)) localStorage.setItem(name, value);
        }, saved);
        const show = async () => {
          await page
            .locator(readiness[id + path])
            .first()
            .waitFor({ timeout: 15000 });
          await page.waitForTimeout(250);
          await page.evaluate(axe);
        };
        await page.goto(components[id].origin + path);
        await show();
        const { dir, lang, title, shown } = await page.evaluate(() => ({
          dir: document.documentElement.dir,
          lang: document.documentElement.lang,
          title: document.title,
          shown: document.documentElement.dataset.theme,
        }));
        assert.equal(dir, 'rtl');
        assert.equal(lang, 'he');
        assert.ok(title);
        assert.equal(shown, theme);
        assert.deepEqual(await violations(page), []);
        if (!thorough) return;

        const { stops, hidden } = await hiddenStops(page);
        assert.ok(stops > 0 && stops < maximumStops, stops + ' stops');
        assert.deepEqual(hidden, []);

        const broken = [];
        let opened = 0;
        // Each menu, dialog and page is opened on a fresh page, so that one does not cover the next.
        for (const selector of [openers, views[id + path]].filter(Boolean)) {
          const count = await page.locator(selector).count();
          for (let index = 0; index < count; index++) {
            // A reload would keep the page that the address names.
            await page.goto('about:blank');
            await page.goto(components[id].origin + path);
            await show();
            const opener = page.locator(selector).nth(index);
            if (!(await opener.isVisible()) || !(await opener.isEnabled())) continue;
            // What stands behind an open dialog is not reached either.
            const covered = item => ((top = document.querySelector('dialog:modal')) => !!top && !top.contains(item))();
            if (await opener.evaluate(covered)) continue;
            const name = await opener.evaluate(item => item.getAttribute('aria-label') || item.textContent.trim());
            await opener.click({ timeout: 3000 });
            await page.waitForTimeout(350);
            // Sections that are folded are part of the page that was opened.
            for (const section of await page.locator('details:not([open]) > summary').all())
              if (selector !== openers && (await section.isVisible())) await section.click({ timeout: 3000 });
            broken.push(...(await violations(page)).map(line => `after opening ${name}: ${line}`));
            opened++;
          }
        }
        assert.deepEqual(broken, []);
        t.diagnostic(`${stops} stops, ${opened} opened`);
      });
});

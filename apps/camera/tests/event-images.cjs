// Browser regression for the list of events over the picture. A day can have hundreds of pictures, and only those on the
// screen may be fetched. The built page and invented pictures are enough: no Xiaomi account or service is needed.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const origin = 'https://camera-event-images.example.test';
const read = path => readFileSync(join(__dirname, path), 'utf8');
const picture =
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="green"/></svg>';
const broken = '/picture/1';

/** Counts the pictures that were asked for, and how many of them at the same time. */
async function servePage(page) {
  const asked = [];
  let loading = 0;
  let most = 0;
  await page.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html dir="rtl"><body><main style="width:650px;margin:30px auto"><div class="review-grid"></div></main></body></html>',
      });
    if (path === '/assets/runtime.js')
      return route.fulfill({ contentType: 'text/javascript', body: "export const mount = '';" });
    if (path === '/assets/camera-shell.js')
      return route.fulfill({ contentType: 'text/javascript', body: read('../.web/camera-shell.js') });
    if (path.startsWith('/picture/')) {
      asked.push(path);
      most = Math.max(most, ++loading);
      await new Promise(resolve => setTimeout(resolve, 20));
      loading--;
      return route.fulfill(
        path === broken
          ? { contentType: 'image/jpeg', body: 'broken' }
          : { contentType: 'image/svg+xml', body: picture },
      );
    }
    const name = /^\/assets\/([a-z-]+\.js)$/.exec(path)?.[1];
    if (!name) return route.fulfill({ status: 404 });
    const file = ['bounded-json.js', 'talk-microphone.js'].includes(name)
      ? '../../../shared/ui/' + name
      : '../public/' + name;
    return route.fulfill({ contentType: 'text/javascript', body: read(file) });
  });
  return { asked, most: () => most };
}

async function exerciseEventImages(browser) {
  const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.addInitScript(() => {
      // How many observers follow the pictures now.
      window.watching = 0;
      window.IntersectionObserver = class extends IntersectionObserver {
        constructor(...options) {
          super(...options);
          window.watching++;
        }
        disconnect() {
          super.disconnect();
          window.watching--;
        }
      };
    });
    const pictures = await servePage(page);
    await page.goto(origin);
    for (const path of [
      '../../../shared/ui/presentation.css',
      '../../../shared/ui/base.css',
      '../../../shared/ui/camera-archive.css',
      '../public/style.css',
    ])
      await page.addStyleTag({ content: read(path) });
    await page.evaluate(async () => {
      const { mountReviewTile } = await import('/assets/camera-shell.js');
      const { emptyWorkspace } = await import('/assets/archive-view.js');
      const { archivePresentation } = await import('/assets/archive-presentation.js');
      const rows = Array.from({ length: 24 }, (_, index) => ({
        id: 23 - index,
        at: 1750000000 - index,
        kind: 'person',
        time: '12:00:' + String(59 - index),
        picture: '/picture/' + index,
        available: true,
      }));
      const view = (window.view = mountReviewTile(
        document.querySelector('.review-grid'),
        { id: 'fixture', name: 'מצלמה' },
        { ...emptyWorkspace, rail: true, events: { supported: true, day: '2026-11-24', notice: 'ענן Xiaomi', rows } },
      ));
      const presentation = archivePresentation(view);
      view.update({ actions: { menu: menu => presentation.chooseMenu(menu) } });
    });
    assert.deepEqual(pictures.asked, [], 'closed panel must not fetch images');
    const summary = page.locator('.archive-person-events > summary');
    await summary.click();
    const panel = page.locator('.archive-event-content:popover-open');
    await panel.waitFor();
    await panel.locator('img[data-loaded]').first().waitFor();
    await panel.locator('.image-failed').waitFor();
    assert.equal(await panel.locator('.image-failed').locator('..').isEnabled(), true);
    assert.ok((await panel.locator('img[data-loaded]').count()) < 23, 'opening the panel must not fetch a full day');
    assert.equal(
      await panel.evaluate(node => {
        const bounds = node.getBoundingClientRect(),
          surface = document.querySelector('.archive-screen').getBoundingClientRect();
        return (
          Math.abs(bounds.left - surface.left - 8) < 2 &&
          Math.abs(bounds.top - surface.top - 8) < 2 &&
          node.scrollHeight > node.clientHeight &&
          node.scrollWidth <= node.clientWidth + 1
        );
      }),
      true,
      'panel fits the left side with vertical scrolling only',
    );
    await panel.evaluate(node => {
      node.scrollTop = node.scrollHeight;
    });
    await panel.locator('li').last().locator('img[data-loaded]').waitFor();
    assert.ok(pictures.most() <= 2, 'pictures are fetched two at a time');
    assert.equal(await page.evaluate(() => window.watching), 1);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => window.watching === 0);
    // The pictures that were loaded stay, and one that failed is tried again.
    await summary.click();
    await panel.evaluate(node => {
      node.scrollTop = 0;
    });
    await panel.locator('li').first().locator('img[data-loaded]').waitFor();
    await panel.locator('.image-failed').waitFor();
    const whole = pictures.asked.filter(path => path !== broken);
    assert.equal(new Set(whole).size, whole.length, 'a picture that was loaded is not fetched again');
    await page.evaluate(() => window.view.dispose());
    await page.waitForFunction(() => window.watching === 0);
    assert.equal(await page.locator('.review-video').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
module.exports = { exerciseEventImages };
if (require.main === module)
  (async () => {
    const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, headless: true });
    try {
      await exerciseEventImages(browser);
      console.log('Event image panel: passed');
    } finally {
      await browser.close();
    }
  })().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });

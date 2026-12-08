// Browser regression for the independent thumbnail loader and left panel.
// Use an in-memory fixture: no Xiaomi account or local service is required.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const publicFile = name => readFileSync(join(__dirname, '../public', name), 'utf8');
const moduleURL = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');

async function exerciseEventImages(browser) {
  const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const picture = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="green"/></svg>').toString('base64');
    const rows = Array.from({ length: 24 }, (_, index) => `<li><button class="button" type="button"><span class="archive-event-label"><time>12:00:${String(index).padStart(2, '0')}</time>אדם</span><span class="archive-event-thumbnail"><img alt="" data-url="${index === 1 ? 'data:image/jpeg;base64,AAAA' : picture}"><span class="archive-event-image-fallback">תמונה לא זמינה</span></span></button></li>`).join('');
    await page.setContent(`<!doctype html><html dir="rtl"><body><main style="width:650px;margin:30px auto" class="review-video"><div class="archive-screen" style="height:390px"><button class="archive-fullscreen"><svg><use></use></svg></button></div><div id="fixture-overlay" class="archive-overlay review-archive-dock"><section class="archive-day-rail"><div class="recording-controls"></div><details class="archive-person-events" data-archive-popover><summary>אירועים</summary><div class="archive-event-content" popover="manual"><p class="archive-events-notice">ענן Xiaomi</p><ul class="archive-person-list">${rows}</ul></div></details></section></div><button class="archive-timeline-trigger"></button><output class="archive-time-preview"></output></main></body></html>`);
    await page.addStyleTag({ content: readFileSync(join(__dirname, '../../../shared/ui/base.css'), 'utf8') });
    await page.addStyleTag({ content: publicFile('style.css') });
    // Import the real modules; rewrite only the relative dependency so that
    // the fixture runs without a server (data URLs have no relative base).
    await page.evaluate(async ({ images, presentation }) => {
      const { archiveEventImages } = await import(images);
      const { archivePresentation } = await import(presentation);
      const workspace = document.querySelector('main');
      archiveEventImages(workspace.querySelector('details'));
      archivePresentation(workspace);
    }, { images: moduleURL(publicFile('archive-event-images.js')),
      presentation: moduleURL(publicFile('archive-presentation.js').replace("'./playback-controls.js'", JSON.stringify(moduleURL(publicFile('playback-controls.js'))))) });
    assert.equal(await page.locator('img[src]').count(), 0, 'closed panel must not fetch images');
    await page.locator('summary').click();
    const panel = page.locator('.archive-event-content:popover-open');
    await panel.waitFor();
    await panel.locator('img[data-loaded]').first().waitFor();
    await panel.locator('.image-failed').waitFor();
    assert.equal(await panel.locator('.image-failed').locator('..').isEnabled(), true);
    assert.ok(await panel.locator('img[data-loaded]').count() < 23, 'opening the panel must not fetch a full day');
    assert.equal(await panel.evaluate(node => {
      const bounds = node.getBoundingClientRect(), surface = document.querySelector('.archive-screen').getBoundingClientRect();
      return Math.abs(bounds.left - surface.left - 8) < 2 && Math.abs(bounds.top - surface.top - 8) < 2 &&
        node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth + 1;
    }), true, 'panel fits the left side with vertical scrolling only');
    await panel.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await panel.locator('li').last().locator('img[data-loaded]').waitFor();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
module.exports = { exerciseEventImages };
if (require.main === module) (async () => {
  const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, headless: true });
  try { await exerciseEventImages(browser); console.log('Event image panel: passed'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

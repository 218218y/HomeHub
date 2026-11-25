const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || '../../dreame/node_modules/playwright');

const origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38732);
const executablePath = process.env.BROWSER_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(file => existsSync(file));

(async () => {
  const ids = ['1'.repeat(24), '2'.repeat(24)];
  const queryTimes = [];
  const lookup = Math.floor(Date.parse('2026-11-24T10:12:30+02:00') / 1000);
  const clip = { start: lookup - 8, duration: 60, event: true };
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/cameras', route => route.fulfill({ json: { cameras: ids.map((id, i) => ({ id, name: 'מצלמה ' + (i + 1) })) } }));
    await page.route('**/api/device-capabilities', route => route.fulfill({ json: { devices: ids.map(id => ({ id, recordings: true })) } }));
    await page.route(/\/archive\?at=\d+/, route => {
      const url = new URL(route.request().url());
      queryTimes.push(Number(url.searchParams.get('at')));
      const first = url.pathname.includes(ids[0]);
      return route.fulfill({ json: { match: first ? clip : null, clips: first ? [clip] : [] } });
    });
    await page.route(/\/archive\/\d+/, route => route.fulfill({ status: 502, json: { error: 'clipMissing' } }));
    await page.goto(origin + '/cameras/');
    await page.locator('#open-recordings').click();
    await page.locator('#review-date').fill('2026-11-24');
    await page.locator('#review-time').fill('10:12:30');
    await page.locator('#review-show').click();
    await page.locator('.recording-total').getByText('1:00').waitFor();
    assert.deepEqual(queryTimes, [lookup]);
    assert.equal(await page.locator('.recording-progress input').inputValue(), '8');
    assert.equal(await page.locator('#review-position').textContent(), '10:12:30');
    await page.locator('#review-camera').selectOption(ids[1]);
    await page.getByText('אין הקלטה במצלמה הזו ברגע שנבחר.').waitFor();
    assert.deepEqual(queryTimes, [lookup, lookup]);
    assert.equal(await page.locator('#review-time').inputValue(), '10:12:30');
    assert.equal(await page.locator('.recording-controls').isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(errors, []);
    console.log('Shared recording time, fixed scale and missing recordings passed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

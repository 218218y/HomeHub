const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38737);
const executablePath = process.env.BROWSER_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(file => existsSync(file));

(async () => {
  const ids = ['1'.repeat(24), '2'.repeat(24)];
  const queryTimes = [];
  let preparations = 0;
  const lookup = Math.floor(Date.parse('2026-11-24T10:12:30+02:00') / 1000);
  const clip = { start: lookup - 8, duration: 60, event: true };
  const dates = ['2026-11-24', '2026-11-23'];
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/cameras', route => route.fulfill({ json: { cameras: ids.map((id, i) => ({ id, name: 'מצלמה ' + (i + 1) })) } }));
    await page.route('**/api/device-capabilities', route => route.fulfill({ json: { devices: ids.map(id => ({ id, recordings: true })) } }));
    await page.route('**/archive', route => route.fulfill({ json: { date: dates[0], days: dates, clips: [clip] } }));
    await page.route(/\/archive\?at=\d+/, route => {
      const url = new URL(route.request().url());
      queryTimes.push(Number(url.searchParams.get('at')));
      const first = url.pathname.includes(ids[0]);
      const covered = first && Number(url.searchParams.get('at')) >= clip.start && Number(url.searchParams.get('at')) < clip.start + clip.duration;
      return route.fulfill({ json: { match: covered ? clip : null, clips: first ? [clip] : [], days: dates, catalogStatus: 'partial',
        next: Number(url.searchParams.get('at')) < clip.start ? clip : null } });
    });
    await page.route(/\/archive\/\d+/, async route => {
      if (route.request().method() === 'POST') {
        preparations++;
        const { searchParams } = new URL(route.request().url());
        assert.deepEqual([...searchParams], [['download', '1']]);
        assert.equal(route.request().headers()['x-camera-action'], 'download');
        if (preparations === 1) {
          await new Promise(resolve => setTimeout(resolve, 750));
          await route.abort().catch(() => {});
        } else await route.fulfill({
          contentType: 'application/x-ndjson',
          body: '{"phase":"reading","bytes":8000}\n{"phase":"verifying"}\n{"error":"archiveUnverified"}\n',
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 800));
      await route.fulfill({ status: 502, json: { error: 'clipMissing' } });
    });
    await page.goto(origin + '/cameras/');
    await page.locator('#open-recordings').click();
    await page.locator('#review-date').fill('2026-11-24');
    await page.locator('#review-time').fill('10:12:30');
    await page.locator('#review-show').click();
    await page.locator('.recording-total').getByText('1:00').waitFor();
    const playbackButton = page.locator('.recording-play');
    assert.equal(await page.locator('.day-rail-header .archive-download').isVisible(), true);
    assert.equal(await page.locator('.day-rail-header .day-rail-clock').textContent(), '10:12:30');
    assert.equal(await page.locator('.day-rail-footer, .day-rail-help').count(), 0);
    assert.match(await page.locator('#review-catalog-notice').textContent(), /רשימת הקלטות חלקית/);
    assert.equal(await page.locator('#review-message').textContent(), '');
    assert.equal(await playbackButton.getAttribute('aria-label'), 'השהה');
    await playbackButton.click();
    assert.equal(await playbackButton.getAttribute('aria-label'), 'נגן');
    assert.equal(await playbackButton.locator('use').getAttribute('href'), '/assets/icons.svg#play');
    await playbackButton.click();
    await page.getByText('הקטע אינו זמין. רעננו את רשימת ההקלטות ונסו שוב.').waitFor();
    const speed = page.getByLabel('מהירות צפייה');
    assert.equal(await speed.inputValue(), '1');
    for (const rate of ['0.5', '4', '16']) {
      await speed.selectOption(rate);
      assert.equal(await page.locator('.archive-screen video').evaluate(video => video.playbackRate), Number(rate));
    }
    await page.getByRole('button', { name: 'הורדת קטע' }).click();
    await page.getByRole('button', { name: 'ביטול הורדה' }).click();
    await page.getByText('הכנת ההורדה בוטלה.').waitFor();
    await page.getByRole('button', { name: 'הורדת קטע' }).click();
    await page.locator('.archive-download-status').getByText(/לא ניתן לאמת/).waitFor();
    assert.deepEqual(queryTimes, [lookup]);
    assert.equal(await page.locator('.recording-progress input').inputValue(), '8');
    assert.equal(await page.locator('#review-position').textContent(), '10:12:30');
    assert.equal(await playbackButton.getAttribute('aria-label'), 'נגן');
    const iconUpdates = await playbackButton.evaluate(async button => {
      let changes = 0;
      const video = document.querySelector('.archive-screen video');
      const observer = new MutationObserver(records => { changes += records.length; });
      observer.observe(button, { subtree: true, attributes: true, attributeFilter: ['href', 'aria-label'] });
      for (const name of ['waiting', 'pause', 'timeupdate', 'canplay', 'timeupdate']) video.dispatchEvent(new Event(name));
      await Promise.resolve();
      observer.disconnect();
      return changes;
    });
    assert.equal(iconUpdates, 0);
    assert.equal(await playbackButton.locator('use').getAttribute('href'), '/assets/icons.svg#play');
    await page.locator('#review-camera').selectOption(ids[1]);
    await page.getByText('אין הקלטה במצלמה הזו ברגע שנבחר.').waitFor();
    assert.deepEqual(queryTimes, [lookup, lookup]);
    assert.equal(await page.locator('#review-time').inputValue(), '10:12:30');
    assert.equal(await page.locator('.recording-controls').isVisible(), false);
    const rail = page.locator('.archive-day-rail');
    assert.equal(await rail.locator('.day-rail-dates button').count(), 2);
    assert.equal(await rail.locator('input').getAttribute('aria-valuetext'), '10:12:30');
    const track = rail.locator('input');
    assert.equal(await rail.locator('[data-scale]').count(), 0);
    const tickLabels = await rail.locator('.day-rail-ticks').textContent();
    await track.hover();
    await page.mouse.wheel(0, -180);
    await page.waitForFunction(old => document.querySelector('.day-rail-ticks').textContent !== old, tickLabels);
    assert.deepEqual(queryTimes, [lookup, lookup]);
    const screen = page.locator('.archive-screen');
    const archiveVideo = await screen.locator('video').elementHandle();
    await screen.dblclick({ position: { x: 80, y: 70 } });
    await page.waitForFunction(() => document.fullscreenElement?.matches('.review-video') || document.querySelector('.review-video').classList.contains('archive-fallback-fullscreen'));
    assert.equal(await rail.locator('input').getAttribute('aria-valuetext'), '10:12:30');
    assert.equal(await screen.locator('video').evaluate((video, original) => video === original, archiveVideo), true);
    assert.equal(await page.locator('.review-video').getByText(/רשימת הקלטות חלקית/).count(), 0);
    await page.getByRole('button', { name: 'צא ממסך מלא' }).click();
    await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('.review-video').classList.contains('archive-fallback-fullscreen'));
    assert.deepEqual(queryTimes, [lookup, lookup]);
    await track.press('ArrowLeft');
    await page.locator('.archive-gap-next').waitFor();
    assert.equal(queryTimes.at(-1), lookup - 15);
    await page.locator('.archive-gap-next').click();
    await page.waitForFunction(() => document.querySelector('#review-time').value === '10:12:22');
    await rail.locator('input[aria-valuetext="10:12:22"]').waitFor();
    assert.equal(await speed.inputValue(), '16');
    assert.equal(await page.locator('.archive-screen video').evaluate(video => video.defaultPlaybackRate), 16);
    assert.equal(await rail.locator('input').getAttribute('aria-valuetext'), '10:12:22');
    await rail.locator('.day-rail-dates button').first().click();
    await page.waitForFunction(() => document.querySelector('#review-date').value === '2026-11-23');
    const dstWidths = await page.evaluate(async () => {
      const { localSeconds } = await import('/assets/archive-timeline.js');
      return [
        localSeconds('2026-03-28', '00:00') - localSeconds('2026-03-27', '00:00'),
        localSeconds('2026-10-26', '00:00') - localSeconds('2026-10-25', '00:00'),
      ];
    });
    assert.deepEqual(dstWidths, [23 * 3600, 25 * 3600]);
    await page.locator('#review-date').fill('2026-10-25');
    await page.locator('#review-time').fill('01:30:00');
    await page.locator('#review-occurrence').selectOption('1');
    await page.locator('#review-show').click();
    await page.getByText('אין הקלטה במצלמה הזו ברגע שנבחר.').waitFor();
    assert.equal(queryTimes.at(-1), Date.parse('2026-10-25T01:30:00+02:00') / 1000);
    const beforeDrag = queryTimes.length;
    await track.hover();
    await page.mouse.wheel(0, -180);
    const box = await track.boundingBox();
    await page.mouse.move(box.x + box.width * 0.55, box.y + 15);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.35, box.y + 15, { steps: 6 });
    assert.equal(await page.locator('.archive-time-preview').isVisible(), true);
    assert.equal(queryTimes.length, beforeDrag);
    const chosen = Number(await track.inputValue());
    assert.equal(await rail.locator('.day-rail-clock').textContent(), '01:30:00');
    await page.mouse.up();
    await page.waitForFunction(at => new URLSearchParams(location.search).get('at') === String(at), chosen);
    await page.waitForFunction(() => document.querySelector('#review-message').textContent !== 'בודק הקלטות בשעה שנבחרה…');
    assert.equal(queryTimes.length, beforeDrag + 1);
    assert.equal(queryTimes.at(-1), chosen);
    assert.equal(await page.locator('.archive-time-preview').isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(errors, []);
    console.log('Shared recording time, gesture zoom, fullscreen and missing recordings passed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

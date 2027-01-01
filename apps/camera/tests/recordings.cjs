const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { routeRecordings } = require('./archive-channel.cjs');
const { exerciseEventImages } = require('./event-images.cjs');
const { exerciseCameraSettings } = require('./camera-settings.cjs');
const { exerciseVideoZoom } = require('./video-zoom.cjs');

let origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38737);
const executablePath =
  process.env.BROWSER_PATH ||
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(file => existsSync(file));

// Move the real pointer over a transient control before asking Playwright to
// click it. An invisible control must not accept pointer input.
async function clickTransient(page, control) {
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  assert.ok(box, 'the control has a layout box');
  await page.mouse.move(box.x + box.width / 2 - 1, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await control.click();
}

// The recordings page opens without a camera: the viewer marks what to watch.
async function chooseCameras(page, ...names) {
  const picker = page.locator('.review-camera-picker');
  await page.locator('#review-camera input').first().waitFor({ state: 'attached' });
  if (!(await picker.evaluate(list => list.open))) await picker.locator('summary').click();
  for (const name of names) await page.getByRole('checkbox', { name, exact: true }).check();
}

async function assertViewport(locator) {
  assert.equal(
    await locator.evaluate(node => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      return [left, top, right - innerWidth, bottom - innerHeight].every(value => Math.abs(value) < 1);
    }),
    true,
    'the picture should fill the viewport',
  );
}

async function startFixture() {
  if (!process.env.HOMEHUB_RECORDINGS_FIXTURE) return async () => {};
  const listen = async () => {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    return socket;
  };
  const [camera, engine] = await Promise.all([listen(), listen()]);
  const port = camera.address().port;
  const enginePort = engine.address().port;
  const dir = await mkdtemp(join(tmpdir(), 'homehub-recordings-'));
  engine.close();
  await new Promise(resolve => camera.close(resolve));
  origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [join(__dirname, '..', 'server.mjs')], {
    env: {
      ...process.env,
      CAMERA_DATA_DIR: dir,
      CAMERA_HUB_PORT: String(port),
      HOMEHUB_PORT: String(port),
      CAMERA_GO2RTC_PORT: String(enginePort),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
    windowsHide: true,
  });
  const closed = once(child, 'exit');
  const stop = async () => {
    child.kill();
    await closed;
    await rm(dir, { force: true, recursive: true });
  };
  try {
    for (let i = 0; i < 60 && child.exitCode === null; i++) {
      const response = await fetch(origin + '/cameras/').catch(() => null);
      if (response?.ok) return stop;
      await delay(100);
    }
    throw new Error('Isolated Camera Hub did not serve the built camera frontend.');
  } catch (error) {
    await stop();
    throw error;
  }
}

(async () => {
  const ids = ['1'.repeat(24), '2'.repeat(24)];
  const queryTimes = [];
  let preparations = 0;
  let eventRequests = 0;
  const lookup = Math.floor(Date.parse('2026-11-24T10:12:30+02:00') / 1000);
  const clip = { start: lookup - 8, duration: 60, event: true };
  const dates = ['2026-11-24', '2026-11-23'];
  const stop = await startFixture();
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    await exerciseVideoZoom(browser);
    await exerciseEventImages(browser);
    await exerciseCameraSettings(browser, origin);
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: ids.map((id, i) => ({
            id,
            name: 'מצלמה ' + (i + 1),
            features: { recordings: true, eventMetadata: i === 0 },
          })),
        },
      }),
    );
    await page.route('**/events?*', route => {
      eventRequests++;
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill({
        json: {
          scope: 'lens',
          partial: false,
          events: [
            { atMs: lookup * 1000, kind: 'person' },
            { atMs: (lookup + 20) * 1000, kind: 'person' },
            { atMs: (lookup + 90) * 1000, kind: 'person' },
            { atMs: (lookup + 100) * 1000, kind: 'motion' },
          ].filter(event => event.atMs >= Number(query.get('begin')) && event.atMs < Number(query.get('end'))),
        },
      });
    });
    await page.route(
      url => url.pathname.endsWith('/archive') && !url.searchParams.has('at'),
      route => {
        const date = new URL(route.request().url()).searchParams.get('date') ?? dates[0];
        return route.fulfill({
          json: { date, days: dates, clips: date === dates[0] ? [clip] : [], timeZone: 'Asia/Jerusalem' },
        });
      },
    );
    await page.route(/\/archive\?at=\d+/, route => {
      const url = new URL(route.request().url());
      queryTimes.push(Number(url.searchParams.get('at')));
      const first = url.pathname.includes(ids[0]);
      const covered =
        first &&
        Number(url.searchParams.get('at')) >= clip.start &&
        Number(url.searchParams.get('at')) < clip.start + clip.duration;
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(
        new Date(Number(url.searchParams.get('at')) * 1000),
      );
      return route.fulfill({
        json: {
          date,
          timeZone: 'Asia/Jerusalem',
          match: covered ? clip : null,
          clips: first && date === dates[0] ? [clip] : [],
          days: dates,
          catalogStatus: 'partial',
          next: Number(url.searchParams.get('at')) < clip.start ? clip : null,
        },
      });
    });
    await routeRecordings(page, async route => {
      if (route.request().method() === 'POST') {
        preparations++;
        const { searchParams } = new URL(route.request().url());
        assert.deepEqual(
          [...searchParams],
          [
            ['download', '1'],
            ['duration', '60'],
          ],
        );
        assert.equal(route.request().headers()['x-camera-action'], 'download');
        if (preparations === 1) {
          await new Promise(resolve => setTimeout(resolve, 750));
          await route.abort().catch(() => {});
        } else
          await route.fulfill({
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
    await chooseCameras(page, 'מצלמה 1');
    await page.locator('#review-date').fill('2026-11-24');
    await page.locator('#review-time').fill('10:12:30');
    await page.locator('#review-show').click();
    await page.locator('.recording-total').getByText('1:00').waitFor();
    const playbackButton = page.locator('.recording-play');
    assert.equal(await page.locator('.day-rail-header .archive-download').count(), 0);
    assert.equal(await page.locator('.archive-day-rail + .archive-export .archive-download').isVisible(), true);
    assert.equal(await page.locator('.archive-screen > .recording-controls .recording-audio').isVisible(), true);
    assert.equal(await page.locator('.day-rail-header .day-rail-clock').textContent(), '10:12:30');
    assert.equal(await page.locator('.day-rail-footer, .day-rail-help').count(), 0);
    assert.match(await page.locator('#review-catalog-notice').textContent(), /רשימת הקלטות חלקית/);
    const eventPanel = page.locator('.archive-person-events');
    const personMarkers = page.locator('.day-rail-person');
    const previousPerson = page.getByRole('button', { name: 'אירוע האדם הקודם' });
    const nextPerson = page.getByRole('button', { name: 'אירוע האדם הבא' });
    await personMarkers.nth(1).waitFor();
    assert.equal(eventRequests, 1);
    assert.equal(await nextPerson.isEnabled(), true);
    await eventPanel.locator('summary').click();
    assert.match(
      await eventPanel.locator('.archive-events-notice').textContent(),
      /המצלמה לא העלתה תמונות של האירועים/,
    );
    assert.equal(await eventPanel.locator('.archive-event-thumbnail').count(), 0);
    const person = eventPanel.getByRole('button', { name: /10:12:30.*אדם/ });
    const uncoveredPerson = eventPanel.getByRole('button', { name: /אדם.*אין כיסוי/ });
    const motion = eventPanel.getByRole('button', { name: /תנועה.*אין כיסוי/ });
    await person.waitFor();
    assert.equal(await eventPanel.locator('.archive-event-content').evaluate(el => el.matches(':popover-open')), true);
    assert.equal(await person.isEnabled(), true);
    assert.equal(await uncoveredPerson.isDisabled(), true);
    assert.equal(await motion.isDisabled(), true);
    await eventPanel.locator('summary').click();
    await personMarkers.nth(1).waitFor();
    assert.equal(await personMarkers.count(), 2);
    assert.equal(
      await personMarkers.first().evaluate(mark => getComputedStyle(mark).backgroundColor),
      'rgb(100, 214, 250)',
    );
    assert.equal(
      await personMarkers.first().evaluate(mark => mark.offsetHeight === mark.parentElement.offsetHeight),
      true,
    );
    assert.equal(await previousPerson.isEnabled(), true); // A preceding catalog day is searchable.
    assert.equal(await nextPerson.isEnabled(), true);
    assert.equal(await page.locator('.review-video .archive-navigation-status').textContent(), '');
    assert.equal(await playbackButton.getAttribute('aria-label'), 'השהה');
    await playbackButton.click();
    assert.equal(await playbackButton.getAttribute('aria-label'), 'נגן');
    assert.equal(await playbackButton.locator('use').getAttribute('href'), '/assets/icons.svg#play');
    await playbackButton.click();
    await page.getByText('הקטע אינו זמין. רעננו את רשימת ההקלטות ונסו שוב.').waitFor();
    const speed = page.locator('.recording-speed');
    const speedMenu = page.locator('.archive-screen .recording-speed-menu');
    assert.equal(await speed.textContent(), '1×');
    for (const rate of ['0.5', '4', '16']) {
      await speed.click();
      await speedMenu.waitFor();
      assert.deepEqual(await speedMenu.getByRole('button').allTextContents(), ['0.5×', '1×', '4×', '16×']);
      await speedMenu.getByRole('button', { name: rate + '×', exact: true }).click();
      await speedMenu.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('.archive-screen video').evaluate(video => video.playbackRate), Number(rate));
    }
    await page.getByRole('button', { name: 'הורדת קטע' }).click();
    await page.getByRole('button', { name: 'ביטול הורדה' }).click();
    await page.getByText('הכנת ההורדה בוטלה.').waitFor();
    await page.getByRole('button', { name: 'הורדת קטע' }).click();
    await page
      .locator('.archive-download-status')
      .getByText(/לא ניתן לאמת/)
      .waitFor();
    const originalVideo = await page.locator('.archive-screen video').elementHandle();
    await clickTransient(page, page.getByRole('button', { name: 'מסך מלא', exact: true }));
    const fullscreenRail = page.locator('.viewer-fullscreen .archive-day-rail');
    assert.equal(await fullscreenRail.isVisible(), false);
    const timelineHandle = page.locator('.viewer-fullscreen .archive-timeline-trigger');
    assert.equal((await timelineHandle.textContent()).trim(), '');
    assert.equal(await timelineHandle.getAttribute('aria-label'), 'ציר הקלטות');
    await timelineHandle.click();
    await fullscreenRail.waitFor();
    assert.equal(await fullscreenRail.locator('.day-rail-person').count(), 2);
    assert.equal(await fullscreenRail.locator('select.day-rail-dates').inputValue(), dates[0]);
    await eventPanel.locator('summary').click();
    await eventPanel.locator('.archive-event-content:popover-open').waitFor();
    await page.keyboard.press('Escape');
    await eventPanel.locator('.archive-event-content:popover-open').waitFor({ state: 'hidden' });
    assert.equal(await fullscreenRail.isVisible(), true);
    assert.equal(await nextPerson.isEnabled(), true);
    assert.equal(
      await page.locator('.viewer-fullscreen .archive-overlay').evaluate(panel => {
        const { left, right, bottom } = panel.getBoundingClientRect();
        return (
          left === 0 &&
          right === innerWidth &&
          bottom === innerHeight &&
          panel.scrollWidth <= panel.clientWidth + 1 &&
          panel.scrollHeight <= panel.clientHeight + 1
        );
      }),
      true,
    );
    assert.equal(await page.locator('.archive-export').isVisible(), false);
    assert.equal(
      await page.locator('.archive-screen video').evaluate((video, original) => video === original, originalVideo),
      true,
    );
    await clickTransient(page, page.getByRole('button', { name: 'צא ממסך מלא' }));
    await page.locator('.archive-export').waitFor();
    assert.deepEqual(queryTimes, [lookup]);
    assert.equal(await page.locator('.recording-progress input').inputValue(), '8');
    assert.equal(await page.locator('#review-position').textContent(), '10:12:30');
    assert.equal(await playbackButton.getAttribute('aria-label'), 'נגן');
    const iconUpdates = await playbackButton.evaluate(async button => {
      let changes = 0;
      const video = document.querySelector('.archive-screen video');
      const observer = new MutationObserver(records => {
        changes += records.length;
      });
      observer.observe(button, { subtree: true, attributes: true, attributeFilter: ['href', 'aria-label'] });
      for (const name of ['waiting', 'pause', 'timeupdate', 'canplay', 'timeupdate'])
        video.dispatchEvent(new Event(name));
      await Promise.resolve();
      observer.disconnect();
      return changes;
    });
    assert.equal(iconUpdates, 0);
    assert.equal(await playbackButton.locator('use').getAttribute('href'), '/assets/icons.svg#play');
    await nextPerson.click();
    await page.locator('.day-rail-track input[aria-valuetext="10:12:42"]').waitFor();
    assert.equal(await nextPerson.isDisabled(), true);
    await previousPerson.click();
    await page.locator('.day-rail-track input[aria-valuetext="10:12:22"]').waitFor();
    await page.waitForFunction(
      () => document.querySelector('.archive-navigation-status').textContent !== 'בודק הקלטות בשעה שנבחרה…',
    );
    assert.equal(eventRequests, 1);
    assert.deepEqual(queryTimes, [lookup, lookup + 12, lookup - 8]);
    await page.locator('#review-time').fill('10:12:30');
    await page.locator('#review-show').click();
    await page.locator('.day-rail-track input[aria-valuetext="10:12:30"]').waitFor();
    await page.getByRole('checkbox', { name: 'מצלמה 1' }).uncheck();
    await page.getByRole('checkbox', { name: 'מצלמה 2' }).check();
    await page
      .locator('.review-video .archive-navigation-status')
      .getByText(/אין כיסוי מאומת/)
      .waitFor();
    const selectionQueries = [lookup, lookup + 12, lookup - 8, lookup, lookup];
    assert.deepEqual(queryTimes, selectionQueries);
    assert.equal(await personMarkers.count(), 0);
    assert.equal(await previousPerson.count(), 0);
    assert.equal(await page.locator('#review-time').inputValue(), '10:12:30');
    assert.equal(await page.locator('.recording-controls').isVisible(), false);
    const rail = page.locator('.archive-day-rail');
    assert.equal(await rail.locator('select.day-rail-dates option').count(), 2);
    assert.equal(await rail.locator('.day-rail-track input').getAttribute('aria-valuetext'), '10:12:30');
    const track = rail.locator('.day-rail-track input');
    assert.equal(await rail.locator('[data-scale]').count(), 0);
    const tickLabels = await rail.locator('.day-rail-ticks').textContent();
    await track.hover();
    await page.mouse.wheel(0, -180);
    await page.waitForFunction(old => document.querySelector('.day-rail-ticks').textContent !== old, tickLabels);
    assert.deepEqual(queryTimes, selectionQueries);
    const screen = page.locator('.archive-screen');
    const archiveVideo = await screen.locator('video').elementHandle();
    await screen.dblclick({ position: { x: 80, y: 70 } });
    await page.locator('.review-video.viewer-fullscreen').waitFor();
    await assertViewport(screen);
    assert.equal(await rail.locator('.day-rail-track input').getAttribute('aria-valuetext'), '10:12:30');
    assert.equal(await screen.locator('video').evaluate((video, original) => video === original, archiveVideo), true);
    assert.equal(
      await page
        .locator('.review-video')
        .getByText(/רשימת הקלטות חלקית/)
        .count(),
      0,
    );
    await clickTransient(page, page.getByRole('button', { name: 'צא ממסך מלא' }));
    await page.locator('.review-video:not(.viewer-fullscreen)').waitFor();
    assert.deepEqual(queryTimes, selectionQueries);
    await track.press('ArrowLeft');
    await page.locator('.archive-gap-next').waitFor();
    assert.equal(queryTimes.at(-1), lookup - 15);
    await page.locator('.archive-gap-next').click();
    await page.waitForFunction(() => document.querySelector('#review-time').value === '10:12:22');
    await rail.locator('.day-rail-track input[aria-valuetext="10:12:22"]').waitFor();
    assert.equal(await speed.textContent(), '16×');
    assert.equal(await page.locator('.archive-screen video').evaluate(video => video.defaultPlaybackRate), 16);
    assert.equal(await rail.locator('.day-rail-track input').getAttribute('aria-valuetext'), '10:12:22');
    await rail.locator('select.day-rail-dates').selectOption('2026-11-23');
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
    await page
      .locator('.review-video .archive-navigation-status')
      .getByText(/אין כיסוי מאומת/)
      .waitFor();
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
    await page.waitForFunction(
      () =>
        document.querySelector('.review-video .archive-navigation-status').textContent !== 'בודק הקלטות בשעה שנבחרה…',
    );
    assert.equal(queryTimes.length, beforeDrag + 1);
    assert.equal(queryTimes.at(-1), chosen);
    assert.equal(await page.locator('.archive-time-preview').isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(errors, []);
    await exercisePersonDays(browser);
    await exerciseNeighbourDays(browser);
    await exercisePointerDuringLoad(browser);
    await exerciseNearestFrame(browser);
    await exerciseMultipleCameras(browser);
    await exerciseCarriedRecording(browser);
    await exerciseSharedHole(browser);
    await exerciseReviewRefresh(browser);
    await exerciseSeveralReviews(browser);
    await exerciseContinuous(browser);
    await exerciseRecordingControl(browser);
    await exerciseRecordingControl(browser, '/apps/camera');
    await exerciseAutomaticCatalogue(browser);
    console.log('Shared recording time, gesture zoom, fullscreen and missing recordings passed');
  } finally {
    await browser?.close();
    await stop();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

async function exercisePersonDays(browser) {
  const page = await browser.newPage();
  const id = '1'.repeat(24);
  const days = ['2026-11-24', '2026-11-23', '2026-11-22', '2026-11-21'];
  const midnight = day => Date.parse(day + 'T00:00:00+02:00') / 1000;
  const clips = day => [{ start: midnight(day) + 3600, duration: 120 }];
  const events = day =>
    day === days[1] || day === days[2]
      ? []
      : [20, 90].map(offset => ({
          atMs: (clips(day)[0].start + offset) * 1000,
          kind: 'person',
        }));
  const localDay = seconds =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(seconds * 1000));
  const eventReads = [],
    cacheReads = [],
    seeks = [];
  try {
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: [{ id, name: 'מצלמת בדיקה', features: { recordings: true, eventMetadata: true } }],
        },
      }),
    );
    await page.route('**/events?*', route => {
      const day = localDay(Number(new URL(route.request().url()).searchParams.get('begin')) / 1000);
      eventReads.push(day);
      return route.fulfill({ json: { scope: 'lens', partial: false, events: events(day) } });
    });
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const query = new URL(route.request().url()).searchParams;
        const at = Number(query.get('at'));
        const day = query.get('date') ?? (at ? localDay(at) : days[0]);
        if (query.has('cacheOnly')) cacheReads.push(day);
        if (at) seeks.push(at);
        const entries = clips(day);
        return route.fulfill({
          json: {
            date: day,
            days,
            clips: entries,
            catalogStatus: 'complete',
            match: entries.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
          },
        });
      },
    );
    await routeRecordings(page, route => route.fulfill({ status: 502, json: { error: 'clipMissing' } }));
    await page.goto(origin + '/cameras/');
    await page.locator('#open-recordings').click();
    await chooseCameras(page, 'מצלמת בדיקה');
    await page.locator('#review-date').fill(days[1]);
    await page.locator('#review-time').fill('12:00:00');
    await page.locator('#review-show').click();
    const previous = page.getByRole('button', { name: 'אירוע האדם הקודם' });
    const next = page.getByRole('button', { name: 'אירוע האדם הבא' });
    const day = page.locator('.day-rail-dates');
    await page.waitForFunction(value => document.querySelector('.day-rail-dates').value === value, days[1]);
    await previous.waitFor();
    await previous.click();
    await page.waitForFunction(value => document.querySelector('.day-rail-dates').value === value, days[3]);
    assert.equal(seeks.at(-1), clips(days[3])[0].start + 82);
    await previous.click();
    await page.waitForFunction(value => document.querySelector('#review-time').value === value, '01:00:12');
    assert.equal(seeks.at(-1), clips(days[3])[0].start + 12);
    await next.click();
    await page.waitForFunction(value => document.querySelector('#review-time').value === value, '01:01:22');
    await next.click();
    await page.waitForFunction(value => document.querySelector('.day-rail-dates').value === value, days[0]);
    assert.equal(seeks.at(-1), clips(days[0])[0].start + 12);
    assert.equal(await day.inputValue(), days[0]);
    assert.ok(cacheReads.includes(days[2]) && cacheReads.includes(days[3]));
    assert.equal(eventReads.filter(value => value === days[3]).length, 1);
  } finally {
    await page.close();
  }
}

// Drag into another day without releasing: its coverage and person markers have
// to be on the ruler already, and nothing may start playing meanwhile.
async function exerciseNeighbourDays(browser) {
  const page = await browser.newPage();
  const id = '1'.repeat(24);
  const days = ['2026-11-24', '2026-11-23', '2026-11-22', '2026-11-21'];
  const midnight = day => Date.parse(day + 'T00:00:00+02:00') / 1000;
  const localDay = seconds =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(seconds * 1000));
  const seeks = [];
  let reading = 0,
    mostReading = 0;
  try {
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: [{ id, name: 'מצלמת בדיקה', features: { recordings: true, eventMetadata: true } }],
        },
      }),
    );
    await page.route('**/events?*', async route => {
      const day = localDay(Number(new URL(route.request().url()).searchParams.get('begin')) / 1000);
      mostReading = Math.max(mostReading, ++reading);
      await delay(60);
      reading--;
      await route
        .fulfill({
          json: { scope: 'lens', partial: false, events: [{ atMs: (midnight(day) + 43200) * 1000, kind: 'person' }] },
        })
        .catch(() => {});
    });
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const query = new URL(route.request().url()).searchParams;
        const at = Number(query.get('at'));
        const day = query.get('date') ?? (at ? localDay(at) : days[0]);
        if (at) seeks.push(at);
        const entries = Array.from({ length: 60 }, (_, index) => ({
          start: midnight(day) + 36000 + index * 600,
          duration: 600,
          event: index % 2 === 0,
        }));
        return route.fulfill({
          json: {
            date: day,
            days,
            clips: entries,
            catalogStatus: 'complete',
            match: entries.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
          },
        });
      },
    );
    await routeRecordings(page, route => route.fulfill({ status: 502, json: { error: 'clipMissing' } }));
    await page.goto(origin + '/cameras/');
    await page.locator('#open-recordings').click();
    await chooseCameras(page, 'מצלמת בדיקה');
    await page.locator('#review-date').fill(days[0]);
    await page.locator('#review-time').fill('12:00:00');
    await page.locator('#review-show').click();
    const track = page.locator('.day-rail-track');
    await page.waitForFunction(value => document.querySelector('.day-rail-dates').value === value, days[0]);
    await track.locator('.day-rail-person').waitFor({ state: 'attached' });
    const before = seeks.length;
    const box = await track.boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + 10, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 10, y, { steps: 6 });
    await page.waitForFunction(
      () =>
        document.querySelector('.day-rail-person') &&
        document.querySelector('.day-rail-event') &&
        !document.querySelector('.day-rail-unloaded'),
      undefined,
      { timeout: 8000 },
    );
    assert.equal(
      await page.locator('.day-rail-dates').inputValue(),
      days[0],
      'the selected day changes only on release',
    );
    assert.equal(seeks.length, before, 'drawing the other day must not open a recording');
    await page.mouse.up();
    await page.waitForFunction(value => document.querySelector('.day-rail-dates').value === value, days[1]);
    assert.equal(seeks.length, before + 1);
    assert.equal(mostReading, 1, 'markers are read one day at a time');
  } finally {
    await page.close();
  }
}

const archiveLease = url => url.pathname.endsWith('/stream') && url.searchParams.get('mode') === 'archive';

// Reading the card takes a moment. Moving the pointer away, over another camera
// and back must neither cancel that read nor start a second one.
async function exercisePointerDuringLoad(browser) {
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
  const ids = ['1', '2'].map(value => value.repeat(24));
  const start = Date.parse('2026-11-24T10:12:30+02:00') / 1000;
  const opened = Promise.withResolvers(),
    answered = Promise.withResolvers();
  const cancelled = [];
  let sessions = 0,
    reads = 0;
  try {
    await page.addInitScript(() =>
      localStorage.setItem('camera-hub.layout.v1', JSON.stringify({ policy: 'keep', groupRooms: false })),
    );
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: ids.map((id, index) => ({
            id,
            layoutId: id,
            name: 'מצלמה ' + (index + 1),
            features: { recordings: true, direct: true, group: id },
          })),
        },
      }),
    );
    await page.routeWebSocket(archiveLease, () => {
      sessions++;
    });
    page.on('requestfailed', request => {
      if (new URL(request.url()).searchParams.has('refresh')) cancelled.push(request.url());
    });
    await page.route(
      url => url.pathname.endsWith('/archive'),
      async route => {
        const cached = new URL(route.request().url()).searchParams.has('cacheOnly');
        if (!cached) {
          reads++;
          opened.resolve();
          await answered.promise;
        }
        return route.fulfill({
          json: cached
            ? { date: null, days: [], clips: [], catalogStatus: 'miss' }
            : {
                date: '2026-11-24',
                days: ['2026-11-24'],
                clips: [{ start, duration: 60 }],
                catalogStatus: 'complete',
                match: null,
              },
        });
      },
    );
    await page.goto(origin + '/cameras/');
    const [tile, peer] = ids.map(id => page.locator('.camera-card[data-id="' + id + '"]'));
    await tile.locator('.archive-timeline-trigger').click();
    await tile.locator('.camera-archive-load').click();
    await opened.promise;
    await page.mouse.move(2, 2);
    await delay(700);
    await peer.locator('.archive-timeline-trigger').hover();
    await delay(700);
    await tile.locator('.archive-timeline-trigger').hover();
    assert.equal(reads, 1);
    assert.deepEqual(cancelled, []);
    answered.resolve();
    await tile.locator('.day-rail-track').waitFor();
    assert.equal(await tile.locator('.camera-archive-alert').isVisible(), false);
    assert.equal(reads, 1);
    assert.equal(sessions, 0, 'the list is read without holding the camera');
  } finally {
    await page.close();
  }
}

// A camera sends from the keyframe before the chosen second and only at its
// natural rate. The picture has to start there at once instead of waiting for
// the exact second, and then build a reserve for the silence between files.
async function exerciseNearestFrame(browser) {
  const page = await browser.newPage();
  const id = '1'.repeat(24);
  const start = Date.parse('2026-11-24T10:12:30+02:00') / 1000;
  const file = readFileSync(join(__dirname, '../../../tests/fixtures/archive-av-red.mp4'));
  try {
    const packet = Buffer.concat([Buffer.from([77, 0, 0, 0, 0]), file]);
    packet.writeUInt32BE(file.length, 1);
    await routeRecordings(page, route =>
      route.fulfill({
        body: packet,
        headers: { 'X-Camera-Video-Type': 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"' },
        // The camera is still recording into this answer: it never ends here.
        open: true,
      }),
    );
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: { inventoryAvailable: true, cameras: [{ id, name: 'מצלמת בדיקה', features: { recordings: true } }] },
      }),
    );
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const clips = [{ start, duration: 60 }];
        return route.fulfill({
          json: { date: '2026-11-24', days: ['2026-11-24'], clips, catalogStatus: 'complete', match: clips[0] },
        });
      },
    );
    await page.goto(origin + '/cameras/recordings/?camera=' + id + '&at=' + (start + 4));
    const video = page.locator('.archive-screen video');
    await page.waitForFunction(
      () => {
        const player = document.querySelector('.archive-screen video');
        return player && !player.hidden && player.currentTime > 0.1;
      },
      undefined,
      { timeout: 5000 },
    );
    assert.ok(
      (await video.evaluate(player => player.currentTime)) < 2,
      'playback starts at the frames the camera sent',
    );
    // Close to the end of what arrived, it slows slightly instead of running dry.
    await page.waitForFunction(
      () => {
        const { playbackRate } = document.querySelector('.archive-screen video');
        return playbackRate < 1 && playbackRate >= 0.9;
      },
      undefined,
      { timeout: 5000 },
    );
  } finally {
    await page.close();
  }
}

async function exerciseMultipleCameras(browser) {
  const context = await browser.newContext({ viewport: { width: 1240, height: 820 } });
  const page = await context.newPage();
  const ids = ['1', '2', '3', '4', '5', '6', '7'].map(value => value.repeat(24));
  const generation = '50f46d38-633f-4a3b-9bf0-360395cccdd6';
  const start = Date.parse('2026-11-24T10:12:30+02:00') / 1000;
  const clips = [{ start, duration: 2 }];
  const requests = [];
  const peerMedia = Promise.withResolvers();
  const autoRefreshes = new Set();
  const file = readFileSync(join(__dirname, '../../../tests/fixtures/archive-av-red.mp4'));
  const packet = (kind, body = Buffer.alloc(0)) => {
    const header = Buffer.alloc(5);
    header.write(kind);
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  };
  try {
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: ids.map((id, index) => ({
            id,
            name: `מצלמה ${index + 1}`,
            features: {
              recordings: true,
              direct: index === 0,
              archiveRecording: index === 0,
              group: index === 3 ? ids[0] : id,
            },
          })),
        },
      }),
    );
    await page.routeWebSocket(archiveLease, socket => socket.send('{"type":"ready"}'));
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const url = new URL(route.request().url());
        const id = url.pathname.split('/').at(-2);
        const at = Number(url.searchParams.get('at'));
        if (at) requests.push([id, at]);
        if (!at && url.searchParams.get('refresh') === '1') autoRefreshes.add(id);
        const date =
          url.searchParams.get('date') ??
          (at
            ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(at * 1000))
            : '2026-11-24');
        const entries = id === ids[2] || date !== '2026-11-24' ? [] : clips;
        return route.fulfill({
          json: {
            date,
            days: ['2026-11-24'],
            clips: entries,
            catalogStatus: 'complete',
            match: entries.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
          },
        });
      },
    );
    await routeRecordings(page, async route => {
      const request = route.request();
      const primary = request.url().includes(ids[0]);
      if (primary) {
        assert.ok(new URL(request.url()).searchParams.get('view'));
        assert.ok(request.headers()['x-camera-capture-tab']);
      }
      if (route.request().url().includes(ids[1])) await peerMedia.promise;
      const report = { start, speed: 1, firstMs: 0, lastMs: 1960, maxGapMs: 40, reason: 'finished' };
      return route
        .fulfill({
          body: Buffer.concat([packet('M', file), packet('A', Buffer.from(JSON.stringify(report))), packet('X')]),
          headers: {
            'X-Camera-Video-Type': 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"',
            ...(primary && { 'X-Camera-Recording-Source': generation }),
          },
        })
        .catch(() => {});
    });
    let archiveRequest;
    await page.route('**/api/live-recordings/**', route => {
      const action = new URL(route.request().url()).pathname.split('/').at(-1);
      if (action === 'release') return route.fulfill({ json: {} });
      if (action === generation) return route.fulfill({ body: file, contentType: 'video/mp4' });
      const request = route.request().postDataJSON();
      if (action === 'start') archiveRequest = request;
      if (action === 'ticket') return route.fulfill({ json: { ticket: generation } });
      return route.fulfill({
        json: {
          id: request.id,
          audio: true,
          ...(action === 'stop' ? { state: 'ready', filename: 'archive.mp4' } : { state: 'recording' }),
        },
      });
    });
    await page.goto(origin + '/cameras/recordings/');
    await page.getByRole('heading', { name: 'אילו מצלמות להציג?' }).waitFor();
    assert.equal(await page.locator('#review-camera input:checked').count(), 0);
    assert.equal(await page.locator('.review-video').count(), 0);
    assert.equal(await page.locator('#review-show').isDisabled(), true);
    await chooseCameras(page, 'מצלמה 1', 'מצלמה 2', 'מצלמה 3');
    assert.equal(await page.locator('.review-empty').count(), 0);
    assert.equal(await page.getByRole('checkbox', { name: 'מצלמה 4' }).isDisabled(), true);
    assert.deepEqual(await page.locator('.review-tile-heading h2').allTextContents(), [
      'מצלמה 1',
      'מצלמה 2',
      'מצלמה 3',
    ]);
    for (const number of [5, 6, 7]) {
      const id = ids[number - 1];
      const refreshed = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname.endsWith(id + '/archive') && url.searchParams.get('refresh') === '1';
      });
      await page.getByRole('checkbox', { name: 'מצלמה ' + number }).check();
      await refreshed;
      assert.ok(autoRefreshes.has(id));
    }
    assert.equal(await page.locator('.review-video').count(), 6);
    for (const number of [5, 6, 7]) await page.getByRole('checkbox', { name: 'מצלמה ' + number }).uncheck();
    assert.equal(requests.length, 0);
    await page.locator('#review-date').fill('2026-11-24');
    await page.locator('#review-time').fill('10:12:30');
    await page.locator('#review-show').click();
    const first = page.getByRole('region', { name: 'מצלמה 1' });
    const second = page.getByRole('region', { name: 'מצלמה 2' });
    const missing = page.getByRole('region', { name: 'מצלמה 3' });
    const firstVideo = first.locator('video');
    const secondVideo = second.locator('video');
    await firstVideo.waitFor();
    await missing.getByText('אין הקלטה במצלמה הזו ברגע שנבחר.').waitFor();
    assert.equal(await firstVideo.evaluate(video => video.paused), true, 'the ready player waits for the other camera');
    assert.deepEqual(
      requests.slice().sort(),
      ids.slice(0, 3).map(id => [id, start]),
    );
    for (const tile of [first, second, missing]) {
      const rail = tile.locator('.archive-day-rail');
      await rail.waitFor();
      assert.equal(await rail.locator('select.day-rail-dates').inputValue(), '2026-11-24');
      assert.equal(await rail.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    }
    const width = (await first.boundingBox()).width;
    const sidebar = page.locator('#review-navigation');
    assert.ok((await sidebar.boundingBox()).x < (await second.boundingBox()).x);
    await page.getByRole('button', { name: 'קפל סרגל בחירה' }).click();
    assert.equal(await sidebar.isVisible(), false);
    assert.ok((await first.boundingBox()).width > width);
    assert.equal((await first.boundingBox()).y, (await second.boundingBox()).y);
    peerMedia.resolve();
    await secondVideo.waitFor();
    await page.waitForFunction(() => {
      const [a, b] = [...document.querySelectorAll('.review-video video')];
      return (
        !a.paused &&
        !b.paused &&
        a.currentTime > 0.15 &&
        b.currentTime > 0.15 &&
        Math.abs(a.currentTime - b.currentTime) < 0.3
      );
    });
    await page.getByRole('button', { name: 'השהה הכול' }).click();
    assert.equal(await firstVideo.evaluate(video => video.paused), true);
    assert.equal(await secondVideo.evaluate(video => video.paused), true);
    assert.equal(await firstVideo.evaluate(video => video.muted), false);
    assert.equal(await secondVideo.evaluate(video => video.muted), false);
    // The buttons of every camera stand on its picture, and leave it when the pointer rests.
    await first.locator('.archive-screen').hover({ position: { x: 60, y: 40 } });
    await first.locator('.archive-screen .recording-play').waitFor();
    await page.waitForFunction(() => !document.querySelector('.review-video.archive-playback-active'));
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.archive-screen:has(video:not([hidden])) > .recording-controls')].every(
        controls => getComputedStyle(controls).opacity === '0',
      ),
    );
    for (const tile of [first, second])
      assert.equal(await tile.locator('.archive-screen > .recording-controls .recording-capture').count(), 1);
    await clickTransient(page, first.getByRole('button', { name: 'הקלט צפייה מהארכיון' }));
    const downloaded = page.waitForEvent('download');
    await clickTransient(page, first.getByRole('button', { name: 'עצור הקלטה' }));
    assert.equal((await downloaded).suggestedFilename(), 'archive.mp4');
    assert.equal(archiveRequest.generation, generation);
    assert.equal(archiveRequest.audio, true);
    assert.ok(archiveRequest.mediaMs >= 0);
    await page.getByRole('button', { name: 'נגן הכול' }).click();
    assert.equal(await firstVideo.evaluate(video => video.paused), false);
    assert.equal(await secondVideo.evaluate(video => video.paused), false);
    await clickTransient(page, first.getByRole('button', { name: 'השהה', exact: true }));
    assert.equal(await firstVideo.evaluate(video => video.paused), true);
    assert.equal(await secondVideo.evaluate(video => video.paused), false);
    await clickTransient(page, first.getByRole('button', { name: 'נגן', exact: true }));
    const old = await firstVideo.elementHandle();
    await page.getByRole('button', { name: 'פתח סרגל בחירה' }).click();
    await page.getByRole('checkbox', { name: 'מצלמה 3' }).uncheck();
    assert.equal(await firstVideo.evaluate((video, node) => video === node, old), true);
    assert.equal(await missing.count(), 0);
    assert.deepEqual(await page.evaluate(() => new URL(location.href).searchParams.getAll('camera')), ids.slice(0, 2));
    const beforeLocalSeek = requests.length;
    const sought = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith(ids[0] + '/archive') && url.searchParams.has('at');
    });
    await first.locator('.day-rail-track input').press('Home');
    await sought;
    assert.ok(requests.length > beforeLocalSeek);
    assert.ok(requests.slice(beforeLocalSeek).every(([id]) => id === ids[0]));
    assert.equal(await page.locator('#review-time').inputValue(), '10:12:30');
    await page.setViewportSize({ width: 390, height: 780 });
    assert.ok((await first.boundingBox()).y < (await second.boundingBox()).y);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator('#review-time').fill('10:12:30');
    await page.locator('#review-show').click();
    await page.getByRole('button', { name: 'השהה הכול' }).click();
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await page.getByRole('button', { name: 'נגן הכול' }).waitFor();
    await page.waitForFunction(() => {
      const players = [...document.querySelectorAll('.review-video video')];
      return players.length === 2 && players.every(video => video.paused);
    });
  } finally {
    peerMedia.resolve();
    await context.close();
  }
}

// The player reads the card in windows. What is being recorded goes on from one window to the next.
async function exerciseCarriedRecording(browser) {
  const page = await browser.newPage();
  const id = '1'.repeat(24);
  const start = Date.parse('2026-11-24T10:12:30+02:00') / 1000;
  const clips = [0, 2, 4].map(offset => ({ start: start + offset, duration: 2 }));
  const sources = ['a', 'b', 'c'].map(name => name.repeat(8) + '-0000-4000-8000-000000000000');
  const file = readFileSync(join(__dirname, '../../../tests/fixtures/archive-av-red.mp4'));
  const packet = (kind, body = Buffer.alloc(0)) => {
    const header = Buffer.alloc(5);
    header.write(kind);
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  };
  const actions = [];
  try {
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: [
            {
              id,
              name: 'מצלמת בדיקה',
              features: { recordings: true, direct: true, archiveRecording: true, group: id },
            },
          ],
        },
      }),
    );
    await page.routeWebSocket(archiveLease, socket => socket.send('{"type":"ready"}'));
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const at = Number(new URL(route.request().url()).searchParams.get('at'));
        return route.fulfill({
          json: {
            date: '2026-11-24',
            days: ['2026-11-24'],
            clips,
            catalogStatus: 'complete',
            match: clips.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
          },
        });
      },
    );
    const second = Promise.withResolvers();
    await routeRecordings(page, async route => {
      const from = Number(new URL(route.request().url()).pathname.split('/').at(-1));
      const index = clips.findIndex(clip => clip.start === from);
      if (index === 1) await second.promise;
      const report = { start: from, speed: 1, firstMs: 0, lastMs: 1960, maxGapMs: 40, reason: 'finished' };
      return route.fulfill({
        body: Buffer.concat([packet('M', file), packet('A', Buffer.from(JSON.stringify(report))), packet('X')]),
        headers: {
          'X-Camera-Video-Type': 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"',
          'X-Camera-Recording-Source': sources[index],
        },
      });
    });
    await page.route('**/api/live-recordings/**', route => {
      const action = new URL(route.request().url()).pathname.split('/').at(-1);
      if (action === sources[0]) return route.fulfill({ body: file, contentType: 'video/mp4' });
      const request = route.request().postDataJSON();
      if (action !== 'status') actions.push([action, request]);
      if (action === 'ticket') return route.fulfill({ json: { ticket: sources[0] } });
      return route.fulfill({
        json: {
          id: request.id,
          audio: true,
          ...(action === 'stop' ? { state: 'ready', filename: 'archive.mp4' } : { state: 'recording' }),
        },
      });
    });
    await page.goto(origin + '/cameras/recordings/?camera=' + id + '&at=' + start);
    await page.locator('.archive-screen video:not([hidden])').waitFor();
    await clickTransient(page, page.getByRole('button', { name: 'הקלט צפייה מהארכיון' }));
    await page.getByRole('button', { name: 'עצור הקלטה' }).waitFor();
    const followed = page.waitForRequest(request => request.url().endsWith('/follow'));
    second.resolve();
    await followed;
    // The viewer moves to another time, and the recording ends with what was watched.
    const downloaded = page.waitForEvent('download');
    await page.locator('.day-rail-track input').press('Home');
    assert.equal((await downloaded).suggestedFilename(), 'archive.mp4');
    const named = name => actions.filter(([action]) => action === name).map(([, request]) => request);
    const [started] = named('start');
    assert.equal(started.generation, sources[0]);
    assert.equal(started.audio, true);
    for (const [index, next] of named('follow').entries()) {
      assert.equal(next.id, started.id);
      assert.equal(next.previous, sources[index]);
      assert.equal(next.generation, sources[index + 1]);
    }
    assert.equal(named('start').length, 1);
    assert.equal(named('stop').length, 1);
    assert.equal(named('stop')[0].generation, sources[named('follow').length]);
  } finally {
    await page.close();
  }
}

// Cameras shown together share one clock. A hole in one of them must not move it ahead of the others.
async function exerciseSharedHole(browser) {
  const page = await browser.newPage();
  const ids = ['1', '2'].map(value => value.repeat(24));
  const start = Date.parse('2026-11-24T10:12:30+02:00') / 1000;
  const entries = [
    [0, 2, 4, 6, 8, 10],
    [0, 7],
  ].map(offsets => offsets.map(offset => ({ start: start + offset, duration: 2 })));
  const file = readFileSync(join(__dirname, '../../../tests/fixtures/archive-av-red.mp4'));
  const packet = (kind, body = Buffer.alloc(0)) => {
    const header = Buffer.alloc(5);
    header.write(kind);
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  };
  const resumed = Promise.withResolvers();
  try {
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: ids.map((id, index) => ({
            id,
            name: `מצלמה ${index + 1}`,
            features: { recordings: true, group: id },
          })),
        },
      }),
    );
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const url = new URL(route.request().url());
        const clips = entries[ids.indexOf(url.pathname.split('/').at(-2))];
        const at = Number(url.searchParams.get('at'));
        return route.fulfill({
          json: {
            date: '2026-11-24',
            days: ['2026-11-24'],
            clips,
            catalogStatus: 'complete',
            match: clips.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
            next: clips.find(clip => clip.start > at) ?? null,
          },
        });
      },
    );
    await routeRecordings(page, async route => {
      const from = Number(new URL(route.request().url()).pathname.split('/').at(-1));
      if (from === start + 7) resumed.resolve(Date.now());
      const report = { start: from, speed: 1, firstMs: 0, lastMs: 1960, maxGapMs: 40, reason: 'finished' };
      return route
        .fulfill({
          body: Buffer.concat([packet('M', file), packet('A', Buffer.from(JSON.stringify(report))), packet('X')]),
          headers: { 'X-Camera-Video-Type': 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"' },
        })
        .catch(() => {});
    });
    await page.goto(origin + '/cameras/recordings/?camera=' + ids.join('&camera=') + '&at=' + start);
    await page.waitForFunction(() => {
      const videos = [...document.querySelectorAll('.review-video video')];
      return videos.length === 2 && videos.every(video => !video.paused);
    });
    const began = Date.now();
    const second = page.getByRole('region', { name: 'מצלמה 2' });
    await second.locator('.archive-time-preview').getByText('אין הקלטה במשך 5 שניות.').waitFor();
    const waited = (await resumed.promise) - began;
    assert.ok(waited > 6000 && waited < 9000, `the next recording opened after ${waited} ms`);
    await second.locator('video:not([hidden])').waitFor();
  } finally {
    await page.close();
  }
}

async function exerciseReviewRefresh(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const ids = ['1', '2'].map(id => id.repeat(24));
  const requests = [];
  try {
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          cameras: ids.map((id, index) => ({ id, name: `מצלמה ${index + 1}`, features: { recordings: true } })),
        },
      }),
    );
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const url = new URL(route.request().url());
        const params = url.searchParams;
        requests.push({
          id: url.pathname.split('/').at(-2),
          refresh: params.get('refresh'),
          date: params.get('date'),
          at: params.get('at'),
        });
        return params.get('refresh') === '1'
          ? route.fulfill({
              json: { date: '2026-11-24', days: ['2026-11-24'], clips: [], catalogStatus: 'complete', match: null },
            })
          : route.fulfill({ status: 503, json: { error: 'archiveCatalogInvalid' } });
      },
    );
    const initial = page.waitForResponse(response => response.url().includes('/archive') && response.status() === 503);
    await page.goto(origin + '/cameras/recordings/?camera=' + ids[0]);
    await initial;
    const refresh = page.getByRole('button', { name: 'רענן הקלטות', exact: true });
    await refresh.waitFor();
    await page.locator('#review-date').fill('2026-11-24');
    await page.locator('#review-time').fill('10:12:30');
    await refresh.click();
    await refresh.waitFor();
    assert.ok(requests.some(r => r.id === ids[0] && r.refresh === '1' && r.date === '2026-11-24' && !r.at));
    assert.equal(await page.locator('#review-time').inputValue(), '10:12:30');
    await chooseCameras(page, 'מצלמה 2');
    const at = String(Date.parse('2026-11-24T10:12:30+02:00') / 1000);
    const failed = page.waitForResponse(response => response.url().includes('at=' + at) && response.status() === 503);
    await page.locator('#review-show').click();
    await failed;
    const before = requests.length;
    await refresh.click();
    await refresh.waitFor();
    assert.deepEqual(
      requests
        .slice(before)
        .filter(r => r.refresh === '1')
        .map(r => [r.id, r.at])
        .sort(),
      ids.map(id => [id, at]),
    );
    assert.equal(await page.locator('#review-time').inputValue(), '10:12:30');
  } finally {
    await context.close();
  }
}

// Each camera of the live page keeps its own recording. Only the viewer sends it back to live.
async function exerciseSeveralReviews(browser) {
  const page = await browser.newPage({ viewport: { width: 1240, height: 820 } });
  const ids = ['1', '2', '3'].map(value => value.repeat(24));
  const [first, second, lens] = ids;
  const start = Date.parse('2026-11-24T10:12:30+02:00') / 1000;
  const clips = [{ start, duration: 60 }];
  const file = readFileSync(join(__dirname, '../../../tests/fixtures/archive-av-red.mp4'));
  const errors = [];
  try {
    page.on('pageerror', error => errors.push(error.message));
    const packet = Buffer.concat([Buffer.from([77, 0, 0, 0, 0]), file]);
    packet.writeUInt32BE(file.length, 1);
    await routeRecordings(page, route =>
      route.fulfill({
        body: packet,
        headers: { 'X-Camera-Video-Type': 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"' },
        open: true,
      }),
    );
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          // The third is another lens of the second camera.
          cameras: ids.map((id, index) => ({
            id,
            layoutId: id,
            name: 'מצלמה ' + (index + 1),
            features: { recordings: true, group: id === first ? first : second },
          })),
        },
      }),
    );
    await page.route(
      url => url.pathname.endsWith('/archive'),
      route => {
        const at = new URL(route.request().url()).searchParams.get('at');
        return route.fulfill({
          json: {
            date: '2026-11-24',
            days: ['2026-11-24'],
            clips,
            catalogStatus: 'complete',
            match: at === null ? null : clips[0],
          },
        });
      },
    );
    await page.addInitScript(() => {
      window.claims = [];
      new BroadcastChannel('camera-hub-archive').addEventListener('message', ({ data }) => {
        if (data.groups) window.claims.push(data.groups);
      });
    });
    await page.goto(origin + '/cameras/');
    const card = id => page.locator('.camera-card[data-id="' + id + '"]');
    const plays = id =>
      page.waitForFunction(id => {
        const video = document.querySelector('.camera-card[data-id="' + id + '"] .archive-screen video');
        return video && !video.hidden && !video.paused && video.currentTime > 0.1;
      }, id);
    const isReviewed = id => card(id).evaluate(node => node.classList.contains('archive-selected'));
    const watch = async id => {
      await card(id).locator('.archive-timeline-trigger').hover();
      const track = card(id).locator('.day-rail-track input');
      await track.waitFor();
      await track.evaluate((input, at) => {
        input.value = at;
        input.dispatchEvent(new Event('change'));
      }, start + 4);
      await plays(id);
    };
    await watch(first);
    const picture = await card(first).locator('.archive-screen video').elementHandle();
    const stays = async () => {
      assert.equal(await isReviewed(first), true, 'the first camera still shows its recording');
      assert.equal(await picture.evaluate(video => video.isConnected && !video.hidden), true, 'in the same player');
    };
    // The timeline of another camera, its recording, and a lens that shares the connection of that camera.
    await card(second).locator('.archive-timeline-trigger').hover();
    await card(second).locator('.day-rail-track').waitFor();
    await stays();
    await watch(second);
    await stays();
    await watch(lens);
    await stays();
    assert.equal(await isReviewed(second), false, 'two lenses of one camera cannot both read its card');
    assert.deepEqual(
      (await page.evaluate(() => window.claims)).filter(groups => groups.length === 2).at(0),
      [first, second],
      'other tabs learn about both cameras',
    );
    // The viewer sends one back, and the other goes on.
    await card(lens).locator('.archive-timeline-trigger').hover();
    await card(lens).locator('.camera-archive-return').click();
    assert.equal(await isReviewed(lens), false);
    await stays();
    // The window of the archive covers the page, so the recording waits and goes on after it.
    await card(second).locator('.archive-timeline-trigger').hover();
    await card(second).locator('.camera-archive-information > summary').click();
    await card(second).locator('.camera-archive-browse').click();
    const dialog = page.locator('#camera-archive');
    await dialog.locator('.archive-close').waitFor();
    assert.equal(await picture.evaluate(video => video.paused), true);
    await dialog.locator('.archive-close').click();
    await plays(first);
    await stays();
    await card(first).locator('.archive-timeline-trigger').hover();
    await card(first).locator('.camera-archive-return').click();
    assert.equal(await isReviewed(first), false);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function exerciseAutomaticCatalogue(browser) {
  const { installMockLiveTransport } = await import('../../../tests/camera-playback-fixture.mjs');
  const context = await browser.newContext({ viewport: { width: 1080, height: 740 } });
  try {
    const page = await context.newPage();
    const [live, idle] = ['c'.repeat(24), 'd'.repeat(24)];
    const date = '2026-11-26';
    const start = Date.parse(date + 'T09:00:00+02:00') / 1000;
    const checks = [];
    const refreshed = new Set();
    let deferIdle = true;
    await installMockLiveTransport(page);
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          go2rtcAvailable: true,
          cameras: [live, idle].map(id => ({
            id,
            name: id === live ? 'שידור חי' : 'מצלמה פנויה',
            features: {
              direct: true,
              recordings: true,
              group: id,
              addressStatus: 'ready',
              catalogWarmup: true,
            },
          })),
        },
      }),
    );
    await page.route(/\/api\/devices\/([a-f0-9]{24})\/(archive|catalog-warmup)(?:\?|$)/, route => {
      const url = new URL(route.request().url());
      const [id, action] = url.pathname.split('/').slice(-2);
      if (action === 'archive') {
        assert.equal(url.searchParams.get('cacheOnly'), '1');
        const hit = refreshed.has(id);
        return route.fulfill({
          json: {
            date: hit ? date : null,
            days: hit ? [date] : [],
            eventDays: [],
            clips: hit ? [{ start, duration: 60 }] : [],
            catalogStatus: hit ? 'complete' : 'miss',
          },
        });
      }
      checks.push({ id, action });
      if (id === idle && deferIdle) {
        deferIdle = false;
        return route.fulfill({ json: { status: 'deferred', retryInMs: 1200, checkedAt: null } });
      }
      refreshed.add(id);
      return route.fulfill({ json: { status: 'refreshed', retryInMs: 180000 } });
    });
    await page.goto(origin + '/cameras/');
    const card = id => page.locator('.camera-card[data-id="' + id + '"]');
    const liveCard = card(live),
      idleCard = card(idle);
    await idleCard.locator('.archive-timeline-trigger').waitFor();
    assert.deepEqual(checks, [], 'idle inventory and page load should not connect to the card');
    await liveCard.locator('[data-action=play]').click();
    await liveCard.locator('.video-layer video').waitFor();
    const recordingIndex = await page.waitForResponse(response => response.url().endsWith('/catalog-warmup'));
    assert.equal(recordingIndex.ok(), true);
    assert.deepEqual(checks, [{ id: live, action: 'catalog-warmup' }], 'the list is read beside the live picture');
    assert.equal(await liveCard.locator('.archive-timeline-trigger').getAttribute('aria-expanded'), 'false');
    await liveCard.locator('.archive-timeline-trigger').hover();
    await liveCard.locator('select.day-rail-dates').waitFor();
    assert.equal(await liveCard.locator('select.day-rail-dates').inputValue(), '2026-11-26');
    const warm = page.waitForResponse(response => response.url().endsWith('/catalog-warmup'));
    await idleCard.locator('.archive-timeline-trigger').hover();
    assert.equal((await warm).ok(), true);
    await idleCard.locator('select.day-rail-dates').waitFor();
    assert.equal(await idleCard.locator('select.day-rail-dates').inputValue(), '2026-11-26');
    assert.deepEqual(checks, [
      { id: live, action: 'catalog-warmup' },
      { id: idle, action: 'catalog-warmup' },
      { id: idle, action: 'catalog-warmup' },
    ]);
  } finally {
    await context.close();
  }
}

async function exerciseRecordingControl(browser, mount = '') {
  const { installMockLiveTransport } = await import('../../../tests/camera-playback-fixture.mjs');
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  try {
    const page = await context.newPage();
    const id = 'c'.repeat(24);
    const generation = '50f46d38-633f-4a3b-9bf0-360395cccdd6';
    let role = 'control';
    let settingsOnly = false;
    if (mount) {
      const { withoutManifest } = await import('../../../platform/gateway-proxy.mts');
      await page.route(
        url => url.pathname.startsWith(mount + '/'),
        async route => {
          const url = new URL(route.request().url());
          url.pathname = url.pathname.slice(mount.length);
          const response = await route.fetch({ url: url.href });
          if (/^text\/html\b/.test(response.headers()['content-type'] || '')) {
            const body = withoutManifest(await response.text()).replace(
              '</head>',
              '<meta name="homehub-gateway-role" content="' + role + '"></head>',
            );
            return route.fulfill({ response, body });
          }
          return route.fulfill({ response });
        },
      );
    }
    await installMockLiveTransport(page, mount, { generation, audio: true });
    await page.route('**/api/cameras', route =>
      route.fulfill({
        json: {
          inventoryAvailable: true,
          go2rtcAvailable: true,
          cameras: [
            {
              id,
              name: 'מצלמת בדיקה',
              features: {
                direct: true,
                liveRecording: true,
                liveQuality: true,
                originalHighProfile: true,
                talk: true,
                settings: true,
                recordings: true,
                ...(!settingsOnly && { power: true }),
                move: true,
                group: id,
              },
              go2rtcAvailable: true,
            },
          ],
        },
      }),
    );
    const qualityCommands = [];
    await page.route('**/api/devices/' + id + '/quality', route => {
      assert.equal(new URL(route.request().url()).pathname, mount + '/api/devices/' + id + '/quality');
      const body = route.request().postDataJSON();
      assert.equal(route.request().headers()['x-camera-action'], 'quality');
      assert.match(body.view, /^[a-f0-9-]{36}$/);
      assert.match(body.tab, /^[a-f0-9-]{36}$/);
      qualityCommands.push(body.quality);
      return route.fulfill({ json: { sent: true } });
    });
    let request,
      saved = false,
      tickets = 0;
    await page.route('**/api/live-recordings/**', route => {
      const path = new URL(route.request().url()).pathname;
      assert.ok(path.startsWith(mount + '/api/live-recordings/'));
      const action = path.split('/').at(-1);
      if (route.request().method() === 'GET' && action === generation) {
        return route.fulfill({
          contentType: 'video/mp4',
          body: 'fixture',
          headers: { 'Content-Disposition': 'attachment; filename="fixture.mp4"' },
        });
      }
      const data = route.request().postDataJSON();
      assert.equal(data.generation, generation);
      assert.equal(route.request().headers()['x-camera-action'], 'live-recording');
      if (action === 'start') request = data;
      if (action === 'stop') saved = true;
      assert.deepEqual(data, request);
      if (action === 'ticket') {
        tickets++;
        return route.fulfill({ json: { ticket: generation } });
      }
      return route.fulfill({
        json: {
          id: data.id,
          audio: true,
          durationMs: 1000,
          state: saved ? 'ready' : 'recording',
          ...(saved && { filename: 'fixture.mp4' }),
        },
      });
    });
    const fast = { videos: [], plans: [] };
    const fastChanges = [];
    await page.route('**/api/devices/' + id + '/fast-videos**', async route => {
      const path = new URL(route.request().url()).pathname;
      assert.ok(path.startsWith(mount + '/api/devices/' + id + '/fast-videos'));
      if (!path.endsWith('/fast-videos')) return route.fulfill({ contentType: 'video/mp4', body: 'fixture' });
      if (route.request().method() === 'POST') {
        assert.equal(route.request().headers()['x-camera-action'], 'fast-videos');
        const change = route.request().postDataJSON();
        fastChanges.push(change);
        if (change.action === 'order')
          fast.videos.unshift({
            ...{ id: generation, from: change.from, to: change.to, length: change.length, planned: false },
            ...{ state: 'waiting', progress: 0, seconds: 0, bytes: 0, problem: 'fastVideoWaits' },
          });
        if (change.action === 'plan') fast.plans.push({ ...change, action: undefined, id: '6' + generation.slice(1) });
        if (change.action === 'remove') fast.videos.length = 0;
        if (change.action === 'removePlan') fast.plans.length = 0;
      }
      return route.fulfill({ json: fast });
    });
    let powered = true;
    const powerCommands = [];
    let tracking = false;
    let speakerVolume = 90;
    let sensitivity = 0;
    let nightShot = 2;
    let detectPeople = true;
    const settingCommands = [];
    let surveillanceStart = '20:00:00';
    let surveillanceEnd = '06:30:00';
    const surveillanceChanges = [];
    const storagePosts = [];
    let cardOn = true;
    const cardReadings = [];
    let settingReads = 0;
    let zoneBounds = { index: 1, x1: '0.2', y1: '0.2', x2: '0.8', y2: '0.8' };
    let freeKiB = 175000;
    let playedDuringWork;
    const livePictures = () => page.locator('.camera-card .tile-screen video').count();
    await page.route('**/api/devices/' + id + '/settings', async route => {
      assert.equal(new URL(route.request().url()).pathname, mount + '/api/devices/' + id + '/settings');
      settingReads++;
      if (route.request().method() === 'POST') {
        assert.equal(route.request().headers()['x-camera-action'], 'settings');
        const change = route.request().postDataJSON();
        if (change.setting === 'zoneBounds') {
          assert.deepEqual(change.expected, zoneBounds);
          zoneBounds = change.value;
          return route.fulfill({ json: { values: {}, writable: [], observations: { zoneBounds } } });
        }
        if (change.setting === 'surveillanceWindow') {
          assert.deepEqual(change.expected, { start: surveillanceStart, end: surveillanceEnd });
          surveillanceChanges.push(change.value);
          const reported = time => (time.length === 5 ? time + ':00' : time);
          surveillanceStart = reported(change.value.start);
          surveillanceEnd = reported(change.value.end);
          return route.fulfill({
            json: { values: {}, writable: [], observations: { surveillanceStart, surveillanceEnd } },
          });
        }
        if (change.action) {
          storagePosts.push(change);
          if (change.action === 'localStorage') cardOn = change.value;
          if (['format', 'restart'].includes(change.action)) playedDuringWork = await livePictures();
          if (change.action === 'format') cardReadings.push('formatting');
          return route.fulfill({
            json: {
              storageResult: change.action === 'restart' || change.action === 'format' ? 'accepted' : 'verified',
            },
          });
        }
        if (change.setting === 'speakerVolume') {
          assert.deepEqual(change, { setting: 'speakerVolume', expected: speakerVolume, value: 75 });
          speakerVolume = change.value;
        } else if (change.setting === 'detectionSensitivity') {
          assert.deepEqual(change, { setting: 'detectionSensitivity', expected: sensitivity, value: 2 });
          sensitivity = change.value;
        } else if (change.setting === 'nightShot') {
          assert.deepEqual(change, { setting: 'nightShot', expected: nightShot, value: 1 });
          nightShot = change.value;
        } else if (change.setting === 'detectPeople') {
          assert.deepEqual(change, { setting: 'detectPeople', expected: detectPeople, on: !detectPeople });
          detectPeople = change.on;
        } else {
          assert.deepEqual(change, { setting: 'humanTracking', expected: tracking, on: !tracking });
          tracking = change.on;
        }
        settingCommands.push(change);
      }
      // While it formats, the camera reports no capacity.
      const formatting = cardReadings.pop();
      const card = formatting
        ? { sdStatus: formatting }
        : {
            sdStatus: 'ready',
            sdTotalKiB: 250000000,
            sdFreeKiB: freeKiB,
            sdFreePercent: (freeKiB * 100) / 250000000,
          };
      if (formatting) freeKiB = 249900000;
      return route.fulfill({
        json: {
          values: {
            humanTracking: tracking,
            detectPeople,
            motionTracking: false,
            indicatorLight: true,
            nightShot,
            detectionSensitivity: sensitivity,
            crySensitivity: 0,
            fenceEntry: true,
            fenceExit: false,
            fenceOutline: false,
            alarmInterval: 10,
            speakerVolume,
          },
          writable: [
            'humanTracking',
            'detectPeople',
            'indicatorLight',
            'nightShot',
            'detectionSensitivity',
            'crySensitivity',
            'fenceEntry',
            'fenceExit',
            'fenceOutline',
            'alarmInterval',
            'speakerVolume',
          ],
          storageTicket: 'fixture-ticket',
          surveillanceWindowWritable: true,
          storageActions: settingsOnly ? [] : ['recordingMode', 'localStorage', 'format', 'restart'],
          recordingModes: settingsOnly ? [] : ['continuous', 'motion', 'off'],
          observations: {
            zoneBounds,
            recordingMode: 'motion',
            localStorage: cardOn,
            ...card,
            surveillanceStart,
            surveillanceEnd,
            detectMotion: false,
          },
          options: {
            crySensitivity: ['low', 'medium', 'high'].map((label, value) => ({ label, value })),
            detectionSensitivity: [
              { value: 0, label: 'low' },
              { value: 2, label: 'high' },
            ],
            alarmInterval: [
              { value: 5, label: 'minutes' },
              { value: 10, label: 'minutes' },
            ],
            nightShot: [
              { value: 0, label: 'off' },
              { value: 1, label: 'on' },
              { value: 2, label: 'automatic' },
            ],
          },
        },
      });
    });
    await page.route('**/api/devices/' + id + '/power', route => {
      assert.equal(new URL(route.request().url()).pathname, mount + '/api/devices/' + id + '/power');
      if (route.request().method() === 'POST') {
        assert.equal(route.request().headers()['x-camera-action'], 'power');
        const { on, expected } = route.request().postDataJSON();
        assert.equal(expected, powered);
        powerCommands.push(on);
        powered = on;
      }
      return route.fulfill({ json: { on: powered } });
    });
    await page.goto(origin + mount + '/cameras/');
    const tile = page.locator('.camera-card[data-id="' + id + '"]');
    const more = tile.locator('[data-action=more]');
    const full = tile.locator('[data-action=fullscreen]');
    const panel = tile.locator('.tile-actions');
    const openActions = async () => {
      if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
      await panel.waitFor();
    };
    const record = tile.getByRole('button', { name: 'הקלט שידור חי' });
    await more.waitFor();
    assert.equal(await panel.isVisible(), false);
    assert.equal(await full.isVisible(), true);
    assert.equal((await full.boundingBox()).x, (await more.boundingBox()).x);
    assert.ok((await full.boundingBox()).y > (await more.boundingBox()).y);
    await openActions();
    await record.waitFor();
    assert.equal(await record.isDisabled(), true);
    const actions = await panel
      .locator('button:visible')
      .evaluateAll(buttons => buttons.map(button => [button.dataset.action, button.getBoundingClientRect().left]));
    assert.deepEqual(
      actions.map(([name]) => name),
      ['settings', 'size', 'record'],
    );
    assert.ok(actions.every(([, left], index) => !index || actions[index - 1][1] < left));
    await exerciseFastVideos(page, tile, { fast, changes: fastChanges, mount });
    await openActions();
    await tile.locator('[data-action=play]').click();
    await page.waitForFunction(
      () => document.querySelector('[data-action=record]')?.getAttribute('aria-disabled') === 'false',
    );
    assert.equal(await tile.locator('[data-action=talk]').isVisible(), true);
    assert.equal(await tile.locator('video').evaluate(video => video.muted), false);
    await exerciseAngles(page, tile, { id, mount });
    const screen = tile.locator('.tile-screen');
    const quality = tile.locator('.tile-quality-choice');
    const menu = tile.locator('.tile-quality-menu');
    await screen.hover({ position: { x: 80, y: 60 } });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.tile-quality')).opacity === '1');
    await page.waitForFunction(() => {
      const quality = document.querySelector('.tile-quality');
      return getComputedStyle(quality).opacity === '0' && getComputedStyle(quality).pointerEvents === 'none';
    });
    assert.equal(await panel.isVisible(), false);
    assert.equal(await quality.textContent(), 'Auto');
    assert.equal(await tile.locator('.tile-resolution').isVisible(), false);
    const streamCount = await page.evaluate(() => window.fixtureSessions.length);
    const originalVideo = await tile.locator('video').elementHandle();
    const initialProfile = await page.evaluate(() =>
      new URL(window.fixtureSessions.at(-1).path, location.href).searchParams.get('quality'),
    );
    await clickTransient(page, quality);
    await menu.waitFor();
    assert.equal(await menu.locator('.tile-quality-resolution').textContent(), '160×90');
    assert.equal(await menu.locator('[value="high"] .quality-label').textContent(), 'איכות מקורית');
    // The menu stays open even when the activity timer expires.
    await page.waitForFunction(() => !document.querySelector('.tile-screen').classList.contains('playback-active'));
    assert.equal(await menu.isVisible(), true);
    await menu.locator('[value="low"]').click();
    assert.equal(await quality.textContent(), 'Low');
    assert.equal(
      await page.evaluate(
        id =>
          JSON.parse(localStorage.getItem('camera-hub.live-quality.v1')).overrides.find(entry => entry[0] === id)?.[1],
        id,
      ),
      'low',
    );
    assert.equal(await page.evaluate(() => window.fixtureSessions.length), streamCount);
    if (initialProfile === 'high')
      await page.waitForFunction(() =>
        document.querySelector('.tile-quality-connection').textContent.includes('חסכונית'),
      );
    await menu.waitFor({ state: 'hidden' });
    const settings = page.locator('.view-settings');
    await settings.locator('summary').first().click();
    const globalQuality = page.locator('#default-live-quality');
    // Reapply Auto even though it was already the default: the individual Low is cleared.
    await globalQuality.locator('[value="auto"]').click();
    assert.equal(await quality.textContent(), 'Auto');
    await globalQuality.locator('[value="high"]').click();
    assert.equal(await quality.textContent(), 'High');
    assert.equal(await globalQuality.locator('[value="high"]').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('camera-hub.live-quality.v1'))), {
      default: 'high',
      overrides: [],
    });
    await page.waitForFunction(
      () =>
        document.querySelector('.tile-quality-connection').textContent.includes('איכות מקורית') &&
        document.querySelector('.tile-quality-connection').textContent.includes('התבקשה'),
    );
    assert.equal(qualityCommands.at(-1), 'high');
    assert.equal(await tile.locator('video').evaluate((video, original) => video === original, originalVideo), true);
    assert.equal(await page.evaluate(() => window.fixtureSessions.length), streamCount);
    await page.keyboard.press('Escape');
    await openActions();
    await record.click();
    const stop = tile.getByRole('button', { name: 'עצור הקלטה' });
    await stop.waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.equal(await more.evaluate(button => button === document.activeElement), true);
    assert.equal(await stop.isVisible(), false);
    assert.equal(
      await tile.locator('.live-recording').isVisible(),
      true,
      'recording status survives the hidden stop control',
    );
    const downloaded = page.waitForEvent('download');
    await openActions();
    await stop.click();
    assert.equal((await downloaded).suggestedFilename(), 'fixture.mp4');
    await tile.getByRole('button', { name: 'הורד קובץ' }).waitFor();
    assert.equal(saved, true);
    assert.equal(request.audio, true);
    assert.equal(tickets, 1);
    const deviceSettings = page.locator('#camera-device-settings');
    const power = deviceSettings.locator('#camera-device-settings-power');
    await openActions();
    await tile.locator('[data-action=settings]').click();
    const trackingSwitch = deviceSettings.getByRole('switch', { name: 'מעקב אחר אנשים' });
    const switchSize = await trackingSwitch.boundingBox();
    assert.ok(switchSize && switchSize.width >= 40 && switchSize.width <= 46 && switchSize.height <= 28);
    assert.equal(await power.getAttribute('role'), 'switch');
    await trackingSwitch.hover();
    await deviceSettings.getByRole('tooltip').filter({ hasText: 'בלי להזיז את העדשה' }).waitFor();
    await page.keyboard.press('Escape');
    await trackingSwitch.click();
    await trackingSwitch.and(page.locator('input:enabled:checked')).waitFor();
    assert.equal(settingCommands.length, 1);
    assert.equal(await deviceSettings.getByRole('switch', { name: /Home Surveillance/ }).count(), 0);
    assert.equal(await deviceSettings.getByRole('switch', { name: 'מעקב אחר תנועה' }).isDisabled(), true);
    assert.equal(await deviceSettings.getByRole('switch', { name: 'נורית חיווי' }).isChecked(), true);
    await deviceSettings.getByRole('combobox', { name: 'ראיית לילה' }).selectOption('1');
    await page.waitForFunction(
      () => document.querySelector('#camera-device-settings-fields select[name=nightShot]:enabled')?.value === '1',
    );
    assert.equal(settingCommands.length, 2);
    const sensitivityControl = deviceSettings.locator('select[name=detectionSensitivity]');
    assert.deepEqual(await sensitivityControl.locator('option').allTextContents(), ['נמוכה', 'גבוהה']);
    assert.equal(await deviceSettings.locator('select[name=alarmInterval] option:checked').innerText(), '10 דקות');
    await sensitivityControl.selectOption('2');
    await page.waitForFunction(
      () => document.querySelector('select[name=detectionSensitivity]:enabled')?.value === '2',
    );
    assert.equal(settingCommands.length, 3);
    assert.equal(await deviceSettings.locator('select[name=crySensitivity]').inputValue(), '0');
    assert.equal(await deviceSettings.locator('input[name=fenceEntry]').isChecked(), true);
    assert.equal(await deviceSettings.locator('input[name=fenceExit]').isChecked(), false);
    assert.equal(await deviceSettings.locator('input[name=fenceOutline]').isEnabled(), true);
    const peopleSwitch = deviceSettings.getByRole('switch', { name: 'זיהוי אנשים', exact: true });
    assert.equal(await peopleSwitch.isChecked(), true);
    const storage = deviceSettings.getByRole('region', { name: 'הקלטה ואחסון' });
    assert.equal(await storage.getByRole('combobox', { name: 'מצב הקלטה' }).inputValue(), 'motion');
    assert.equal(await storage.getByText('מצב הקלטה', { exact: true }).count(), 1);
    assert.equal(await storage.getByRole('meter').getAttribute('value'), '0.07');
    await storage.getByText('0.07%', { exact: true }).waitFor();
    await storage.getByRole('button', { name: 'פרמוט כרטיס הזיכרון' }).click();
    const erase = storage.getByRole('button', { name: 'מחיקה ופרמוט' });
    assert.equal(await erase.isDisabled(), true);
    await storage.getByRole('textbox').fill('פרמוט');
    assert.equal(await erase.isEnabled(), true);
    await storage.getByRole('button', { name: 'ביטול', exact: true }).click();
    const restart = deviceSettings.getByRole('region', { name: 'הפעלה מחדש' });
    await restart.getByRole('button', { name: 'הפעלה מחדש של המצלמה' }).click();
    await restart.getByRole('button', { name: 'ביטול', exact: true }).click();
    assert.equal(await restart.getByRole('group').count(), 0);
    assert.deepEqual(storagePosts, []);
    assert.deepEqual(await storage.getByRole('combobox', { name: 'מצב הקלטה' }).locator('option').allTextContents(), [
      'תמיד',
      'לפי תנועה',
      'כבויה',
    ]);
    await storage.getByRole('combobox', { name: 'מצב הקלטה' }).selectOption('continuous');
    await storage.getByRole('button', { name: 'ביטול', exact: true }).click();
    assert.equal(await storage.getByRole('combobox', { name: 'מצב הקלטה' }).inputValue(), 'motion');
    await storage.getByRole('button', { name: 'עצירת ההקלטה לכרטיס' }).click();
    await storage.getByRole('button', { name: 'אישור שינוי' }).click();
    await storage.getByRole('button', { name: 'הפעלת ההקלטה לכרטיס' }).waitFor();
    assert.deepEqual(storagePosts, [
      { action: 'localStorage', ticket: 'fixture-ticket', expected: true, value: false },
    ]);
    await storage.getByText('אחסון בכרטיס', { exact: true }).waitFor();
    assert.equal(await storage.getByRole('switch').count(), 0);
    // The camera is formatted only while nobody uses it, so this page closes its picture and then opens it again.
    assert.equal(await livePictures(), 1);
    await storage.getByRole('button', { name: 'פרמוט כרטיס הזיכרון' }).click();
    await storage.getByRole('textbox').fill('פרמוט');
    await storage.getByRole('button', { name: 'מחיקה ופרמוט' }).click();
    await deviceSettings.getByText(/בודק בכרטיס אם הפרמוט בוצע/).waitFor();
    assert.deepEqual(storagePosts.at(-1), { action: 'format', ticket: 'fixture-ticket', confirmation: 'פרמוט' });
    assert.equal(playedDuringWork, 0);
    await page.locator('.camera-card .tile-screen video').waitFor({ state: 'attached' });
    await storage.getByText('באתחול', { exact: true }).waitFor();
    assert.equal(await storage.getByRole('button').count(), 0, 'nothing is offered while the card is followed');
    await deviceSettings.getByText(/הפרמוט הושלם/).waitFor({ timeout: 20000 });
    assert.equal(storagePosts.filter(post => post.action === 'format').length, 1);
    await storage.getByRole('button', { name: 'פרמוט כרטיס הזיכרון' }).waitFor();
    await restart.getByRole('button', { name: 'הפעלה מחדש של המצלמה' }).click();
    await restart.getByRole('button', { name: 'אישור הפעלה מחדש' }).click();
    await deviceSettings.getByText(/בקשת ההפעלה מחדש התקבלה/).waitFor();
    assert.deepEqual(storagePosts.at(-1), { action: 'restart', ticket: 'fixture-ticket', confirmation: 'restart' });
    assert.equal(playedDuringWork, 0);
    await page.locator('.camera-card .tile-screen video').waitFor({ state: 'attached' });
    await deviceSettings.getByRole('button', { name: 'רענון' }).click();
    await storage.waitFor();
    await deviceSettings.locator('summary').filter({ hasText: 'גבולות אזור הזיהוי' }).click();
    const editor = deviceSettings.locator('.bounds-editor[open]');
    const preview = editor.locator('canvas');
    await preview.waitFor();
    assert.deepEqual(await preview.evaluate(el => [el.width, el.height]), [160, 90]);
    const move = editor.getByRole('button', { name: 'הזזת המסגרת' });
    await move.scrollIntoViewIfNeeded();
    const box = await move.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width, box.y + box.height / 2);
    await page.mouse.up();
    await editor.getByRole('button', { name: 'ביטול שינויים' }).click();
    await editor.getByRole('button', { name: 'שמאל למעלה' }).press('ArrowRight');
    await editor.getByRole('button', { name: 'רענון תמונה' }).click();
    await preview.waitFor();
    await deviceSettings.getByRole('button', { name: 'שמירת גבולות' }).click();
    await deviceSettings.getByText('הגבולות נשמרו ואומתו במצלמה.').waitFor();
    assert.equal(zoneBounds.x1, '0.21');
    const report = deviceSettings.getByRole('region', { name: 'שעות ניטור ביתי' });
    await report.waitFor();
    assert.ok(await report.evaluate(el => el.nextElementSibling.classList.contains('camera-observations')));
    await report.getByText('20:00–06:30', { exact: true }).waitFor();
    await report.getByRole('button', { name: 'עריכת שעות ניטור' }).click();
    await report.getByLabel('עד שעה').fill('20:00');
    assert.equal(await report.getByRole('button', { name: 'שמירת שעות' }).isDisabled(), true);
    await report.getByLabel('משעה').fill('21:30');
    await report.getByLabel('עד שעה').fill('07:15');
    await report.getByRole('button', { name: 'שמירת שעות' }).click();
    await report.getByText('21:30–07:15', { exact: true }).waitFor();
    await report.getByRole('button', { name: 'עריכת שעות ניטור' }).click();
    await report.getByRole('switch', { name: 'כל היממה' }).check();
    await report.getByRole('button', { name: 'שמירת שעות' }).click();
    await report.getByRole('button', { name: 'עריכת שעות ניטור' }).click();
    assert.equal(await report.getByRole('switch', { name: 'כל היממה' }).isChecked(), true);
    assert.equal(await report.getByRole('button', { name: 'שמירת שעות' }).isDisabled(), true);
    await report.getByRole('switch', { name: 'כל היממה' }).uncheck();
    await report.getByLabel('עד שעה').fill('22:00');
    await report.getByRole('button', { name: 'שמירת שעות' }).click();
    await report.getByText('00:00–22:00', { exact: true }).waitFor();
    assert.deepEqual(surveillanceChanges, [
      { start: '21:30', end: '07:15' },
      { start: '00:00', end: '23:59:59' },
      { start: '00:00:00', end: '22:00' },
    ]);
    assert.equal(
      await deviceSettings.getByRole('region', { name: 'מצב הניטור' }).getByText('זיהוי קול', { exact: true }).count(),
      0,
    );
    const volume = deviceSettings.getByRole('slider', { name: 'עוצמת רמקול' });
    await volume.fill('75');
    assert.equal(settingCommands.length, 3, 'sliding does not write to the camera');
    await deviceSettings.getByRole('button', { name: 'שמירת עוצמה' }).click();
    await page.waitForFunction(() => document.querySelector('input[name=speakerVolume]:enabled')?.value === '75');
    assert.equal(settingCommands.length, 4);
    await peopleSwitch.click();
    await page.waitForFunction(() => document.querySelector('input[name=detectPeople]:enabled')?.checked === false);
    assert.equal(settingCommands.length, 5);
    assert.equal(await trackingSwitch.isChecked(), true);
    await power.click();
    await page.locator('#camera-power-confirm[open] button[value=cancel]').click();
    await power.waitFor({ state: 'attached' });
    await page.waitForFunction(() => !document.querySelector('#camera-device-settings-power').disabled);
    assert.deepEqual(powerCommands, []);
    for (const expected of [false, true]) {
      await power.click();
      await page.locator('#camera-power-confirm[open] button[value=confirm]').click();
      await page.waitForFunction(expected => {
        const button = document.querySelector('#camera-device-settings-power');
        return !button.disabled && button.checked === expected;
      }, expected);
    }
    assert.deepEqual(powerCommands, [false, true]);
    await deviceSettings.getByRole('button', { name: 'סגירה' }).click();
    if (!mount) {
      settingsOnly = true;
      await page.reload();
      await tile.waitFor();
      await openActions();
      await tile.locator('[data-action=settings]').click();
      await deviceSettings.getByRole('region', { name: 'הקלטה ואחסון' }).waitFor();
      // A camera that has no switch of its own still has settings that can be changed.
      assert.equal(await power.count(), 0);
      assert.equal(await peopleSwitch.isEnabled(), true);
      await deviceSettings.getByRole('button', { name: 'עריכת שעות ניטור' }).waitFor();
    }
    if (mount) {
      // The account of the cameras is managed from every address, by whoever controls them.
      const accountPaths = [];
      await page.route('**/api/xiaomi-account', route => {
        accountPaths.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: { accounts: 0, saved: [] } });
      });
      const openAccount = page.locator('#xiaomi-account-open');
      await page.locator('.view-settings > summary').click();
      await openAccount.click();
      await page.locator('#xiaomi-signin-open:enabled').waitFor();
      assert.deepEqual(accountPaths, [mount + '/api/xiaomi-account']);
      await page.locator('#xiaomi-account').getByRole('button', { name: 'סגור' }).click();
      role = 'view';
      await page.reload();
      await tile.waitFor();
      assert.equal(await openAccount.evaluate(node => node.hidden), true);
      await page.waitForFunction(
        () =>
          !document.querySelector('[data-action=settings]').hidden &&
          document.querySelector('[data-action=talk]').hidden &&
          document.querySelector('[data-action=record]').hidden &&
          document.querySelector('.tile-quality-choice').hidden &&
          document.querySelector('.quality-setting').hidden,
      );
      assert.equal(await page.locator('.quality-setting').evaluate(node => node.hidden), true);
      assert.equal(await tile.locator('.ptz-controls').count(), 0);
      // Whoever only watches finds in the settings the fast videos alone, and nothing is asked of the camera.
      settingReads = 0;
      await openActions();
      await tile.locator('[data-action=settings]').click();
      assert.deepEqual(await deviceSettings.locator('section').allTextContents(), [
        'סרטון מהירשעות של הקלטה בסרטון קצרהכנה, תזמון קבוע, צפייה והורדהפתיחה',
      ]);
      assert.equal(await deviceSettings.getByRole('button', { name: 'רענון' }).count(), 0);
      await deviceSettings.getByRole('button', { name: 'פתיחה' }).click();
      const videos = page.locator('.fast-videos[open]');
      await videos.waitFor();
      assert.equal(await videos.locator('.fast-video-new').count(), 0);
      assert.equal(settingReads, 0);
    }
  } finally {
    await context.close();
  }
}

/** Hours of recordings become a short video: ordered, planned, shown when ready and removed after a question. */
async function exerciseFastVideos(page, tile, { fast, changes, mount }) {
  await tile.locator('[data-action=settings]').click();
  const settings = page.locator('#camera-device-settings');
  const last = settings.locator('.camera-settings-scroll section').last();
  assert.equal(await last.getAttribute('aria-label'), 'סרטון מהיר', 'they are the end of the settings');
  await last.getByRole('button', { name: 'פתיחה' }).click();
  const dialog = page.locator('.fast-videos[open]');
  await dialog.getByText('עדיין אין סרטונים').waitFor();
  await dialog.getByRole('button', { name: 'היממה האחרונה' }).click();
  await dialog.getByRole('button', { name: '15 שניות' }).click();
  await dialog.getByText('כל שנייה בסרטון תראה 96 דקות.').waitFor();
  await dialog.getByRole('button', { name: 'הכנת הסרטון' }).click();
  await dialog.getByText('ממתין שהמצלמה תתפנה').waitFor();
  assert.deepEqual([changes[0].action, changes[0].to - changes[0].from, changes[0].length], ['order', 86400, 15]);
  await dialog.locator('input[type=datetime-local]').first().fill('2020-01-01T10:00');
  assert.equal(await dialog.getByRole('button', { name: 'הכנת הסרטון' }).isDisabled(), true);
  await dialog.getByRole('button', { name: 'קבוע לפי ימים' }).click();
  for (const day of ['ו׳', 'ש׳']) await dialog.getByRole('button', { name: day }).click();
  await dialog.getByRole('button', { name: 'שמירת התזמון' }).click();
  await dialog.getByRole('region', { name: 'תזמונים קבועים' }).waitFor();
  assert.deepEqual(changes[1], { action: 'plan', days: [6, 0, 1, 2, 3], from: '08:00', to: '18:00', length: 15 });
  // The list is read again by itself, so a finished video appears in an open window.
  Object.assign(fast.videos[0], { state: 'ready', progress: 1, seconds: 15, bytes: 24856223, problem: undefined });
  await dialog.getByRole('button', { name: 'ניגון', exact: true }).click();
  const address = mount + '/api/devices/' + 'c'.repeat(24) + '/fast-videos/' + fast.videos[0].id;
  assert.equal(await dialog.locator('video').getAttribute('src'), address);
  const download = dialog.getByRole('link', { name: 'הורדת הסרטון' });
  assert.equal(await download.getAttribute('href'), address + '?download=1');
  assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await dialog.getByRole('button', { name: 'מחיקת הסרטון' }).click();
  assert.equal(changes.length, 2, 'a video is removed only after a question');
  await dialog.getByRole('button', { name: 'השארה' }).click();
  await dialog.getByRole('button', { name: 'מחיקת הסרטון' }).click();
  await dialog.getByRole('group', { name: 'מחיקת הסרטון' }).getByRole('button', { name: 'מחיקת הסרטון' }).click();
  await dialog.getByText('עדיין אין סרטונים').waitFor();
  assert.equal(await dialog.locator('video').count(), 0);
  assert.deepEqual(changes[2], { action: 'remove', id: changes[2].id });
  await dialog.getByRole('button', { name: 'סגירה' }).click();
  await page.waitForFunction(() => !document.querySelector('.fast-videos').open);
  await settings.getByRole('button', { name: 'סגירה' }).click();
}

/** The saved angles beside the arrows: a press moves there, and the list is edited in the same window. */
async function exerciseAngles(page, tile, { id, mount }) {
  const gate = { id: '1'.repeat(24), name: 'שער', angle: 20, elevation: 40, picture: 7 };
  const angles = [gate, { id: '2'.repeat(24), name: 'חניה', angle: 80, elevation: 50 }];
  const [changes, targets] = [[], []];
  let here = { angle: 21, elevation: 43 };
  const arriving = Promise.withResolvers();
  await page.route('**/api/devices/' + id + '/angle?**', async route => {
    const url = new URL(route.request().url());
    assert.equal(url.pathname, mount + '/api/devices/' + id + '/angle');
    assert.match(url.searchParams.get('view'), /^[a-f0-9-]{36}$/);
    assert.equal(route.request().headers()['x-camera-action'], 'angle');
    const { target } = route.request().postDataJSON();
    if (target) {
      targets.push(target);
      if (targets.length === 1) await arriving.promise;
      if (target === targets.at(-1)) here = target;
    }
    return route.fulfill({ json: here }).catch(() => {});
  });
  await page.route('**/api/devices/' + id + '/angles**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    assert.ok(path.startsWith(mount + '/api/devices/' + id + '/angles'));
    if (!path.endsWith('/angles'))
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    if (request.method() === 'POST') {
      assert.equal(request.headers()['x-camera-action'], 'angles');
      const change = request.postDataJSON();
      changes.push(change);
      const { action, id: chosen, name, picture, ...place } = change;
      const at = angles.findIndex(angle => angle.id === chosen);
      if (picture) assert.equal(Buffer.from(picture, 'base64').readUIntBE(0, 3), 0xffd8ff, 'a picture is a JPEG');
      if (action === 'add') angles.push({ id: '3'.repeat(24), name, ...place, picture: 9 });
      if (action === 'rename') angles[at] = { ...angles[at], name };
      if (action === 'picture') angles[at] = { ...angles[at], picture: 8 };
      if (action === 'remove') angles.splice(at, 1);
    }
    return route.fulfill({ json: { angles } });
  });
  const open = tile.locator('[data-action=angles]');
  await clickTransient(page, open);
  const popup = page.locator('.angles-window:popover-open');
  const target = name => popup.getByRole('button', { name, exact: true });
  const pressed = name =>
    page.waitForFunction(
      name => document.querySelector('.angle-target[aria-pressed=true]')?.textContent === name,
      name,
    );
  await pressed('שער');
  // The button is the corner of the picture itself, clear of the arrows, and the window never covers its picture.
  const outside = () =>
    page.waitForFunction(() => {
      const [popup, screen] = ['.angles-window:popover-open', '.tile-screen'].map(name =>
        document.querySelector(name).getBoundingClientRect(),
      );
      return (
        (popup.top >= screen.bottom ||
          popup.bottom <= screen.top ||
          popup.left >= screen.right ||
          popup.right <= screen.left) &&
        popup.top >= 0 &&
        popup.left >= 0 &&
        popup.right <= innerWidth &&
        popup.bottom <= innerHeight
      );
    });
  await outside();
  const corner = await open.evaluate(node => {
    const box = node.getBoundingClientRect();
    const screen = node.closest('.tile-screen').getBoundingClientRect();
    const pad = node.closest('.tile-screen').querySelector('.ptz-arrows').getBoundingClientRect();
    const across = Math.hypot(pad.x + pad.width / 2 - box.right, pad.y + pad.height / 2 - box.bottom);
    return {
      right: Math.abs(screen.right - box.right),
      bottom: Math.abs(screen.bottom - box.bottom),
      clear: across - pad.width / 2 - box.width,
    };
  });
  assert.ok(corner.right <= 1 && corner.bottom <= 1 && corner.clear >= 0, JSON.stringify(corner));
  const size = page.viewportSize();
  for (const viewport of [
    { width: 390, height: 780 },
    { width: 1000, height: 430 },
  ]) {
    await page.setViewportSize(viewport);
    await outside();
  }
  await page.setViewportSize(size);
  await outside();
  assert.equal(
    await target('שער').locator('img').getAttribute('src'),
    mount + '/api/devices/' + id + '/angles/' + gate.id + '?7',
  );
  // A second choice does not wait for the first, and its answer alone says where the camera stands.
  await target('שער').click();
  await popup.locator('.angle-target[data-going]', { hasText: 'שער' }).waitFor();
  await target('חניה').click();
  await pressed('חניה');
  arriving.resolve();
  assert.deepEqual(
    targets.map(({ angle, elevation }) => [angle, elevation]),
    [
      [20, 40],
      [80, 50],
    ],
  );
  // An angle that had no picture gets one by itself, once the camera stands there.
  await target('חניה').locator('img').waitFor();
  assert.deepEqual([changes[0].action, changes[0].id], ['picture', angles[1].id]);
  assert.equal(await popup.locator('.angle-target[aria-pressed=true]').textContent(), 'חניה');

  await popup.getByRole('button', { name: 'שמירת הזווית הנוכחית' }).click();
  const name = popup.getByRole('textbox', { name: 'שם הזווית החדשה' });
  await name.fill('שער');
  await popup.getByText('השם כבר בשימוש').waitFor();
  assert.equal(await popup.getByRole('button', { name: 'שמירה' }).isDisabled(), true);
  await name.press('ArrowLeft');
  await name.fill('גינה');
  await name.press('Enter');
  await target('גינה').waitFor();
  assert.deepEqual([changes[1].name, changes[1].angle, changes[1].elevation], ['גינה', 80, 50]);
  await popup.getByRole('button', { name: 'עריכת הזוויות' }).click();
  await popup.getByRole('button', { name: 'שינוי השם – שער' }).click();
  await popup.getByRole('textbox', { name: 'שם חדש לזווית שער' }).fill('כניסה');
  await popup.getByRole('button', { name: 'שמירה' }).click();
  await popup.getByRole('button', { name: 'מחיקה – כניסה' }).click();
  assert.equal(changes.length, 3, 'an angle is removed only after a question');
  await popup.getByRole('group', { name: 'מחיקת הזווית כניסה' }).getByRole('button', { name: 'מחיקה' }).click();
  await target('כניסה').waitFor({ state: 'detached' });
  assert.deepEqual(changes[3], { action: 'remove', id: gate.id });
  assert.equal(await popup.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  if (process.env.HOMEHUB_ANGLES_SCREENSHOT) await page.screenshot({ path: process.env.HOMEHUB_ANGLES_SCREENSHOT });
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'detached' });
}

async function exerciseContinuous(browser) {
  const { installMockLiveTransport } = await import('../../../tests/camera-playback-fixture.mjs');
  const context = await browser.newContext({ viewport: { width: 1080, height: 740 } });
  const page = await context.newPage();
  async function screenshot(name) {
    const directory = process.env.HOMEHUB_ARCHIVE_SCREENSHOTS;
    if (!directory) return;
    await mkdir(directory, { recursive: true });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(value => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.screenshot({
        path: join(directory, name + '-' + theme + '.png'),
        animations: 'disabled',
        fullPage: name === 'recordings',
      });
    }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
  }
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cameraId = 'a'.repeat(24);
  const peerId = 'b'.repeat(24);
  const group = '1'.repeat(24);
  const begin = Date.parse('2026-11-25T23:59:58+02:00') / 1000;
  const dates = ['2026-11-26', '2026-11-25'];
  const clips = [0, 2, 4, 60].map(offset => ({ start: begin + offset, duration: 2 }));
  const file = readFileSync(join(__dirname, '../../../tests/fixtures/archive-av-red.mp4'));
  const packet = (kind, body = Buffer.alloc(0)) => {
    const header = Buffer.alloc(5);
    header.write(kind);
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  };
  const media = [];
  let holdBoundedRead;
  let cacheLookups = 0;
  let physicalLookups = 0;
  const lookupInstants = [];
  let cacheMissing = true,
    failRefresh = true,
    cacheStatus = 'complete';
  let failMedia = 0,
    shortTail = false;
  const dialogs = [];
  page.on('dialog', async dialog => {
    dialogs.push(dialog.type());
    await dialog.accept();
  });
  const cacheStarted = Promise.withResolvers();
  let releaseCatalog;
  let allowed = false,
    exportGate,
    exportStarted;
  let downloads = 0;
  page.on('download', () => {
    downloads++;
  });
  let exports = 0;
  const turned = new Promise(resolve => {
    releaseCatalog = resolve;
  });
  const items = [cameraId, peerId].map((id, index) => ({
    id,
    layoutId: id,
    name: 'מצלמת בדיקה ' + index,
    room: index ? 'חצר' : 'כניסה',
    features: {
      recordings: index === 0,
      direct: index === 0,
      eventMetadata: index === 0,
      archiveRecording: index === 0,
      group: index ? '2'.repeat(24) : group,
    },
    go2rtcAvailable: true,
    go2rtcConfigured: true,
  }));
  await page.route('**/api/cameras', route =>
    route.fulfill({
      json: {
        cameras: items,
        engineAvailable: true,
        inventoryAvailable: true,
        go2rtcAvailable: true,
      },
    }),
  );
  await page.route('**/api/cameras/presentation', route =>
    route.fulfill({
      json: {
        labels: Object.fromEntries(items.map(({ layoutId, room }) => [layoutId, { alias: '', room }])),
        issue: null,
      },
    }),
  );
  await page.route('**/events?*', route => {
    const query = new URL(route.request().url()).searchParams;
    const atMs = Math.max(begin * 1000, Number(query.get('begin')));
    const events = [{ atMs, kind: 'person' }];
    if (atMs === (begin + 2) * 1000) events.push({ atMs: (begin + 60) * 1000, kind: 'person' });
    return route.fulfill({
      json: {
        scope: 'lens',
        partial: false,
        events: events.filter(
          event => event.atMs >= Number(query.get('begin')) && event.atMs < Number(query.get('end')),
        ),
      },
    });
  });
  await installMockLiveTransport(page);
  const catalogScope = 'a'.repeat(64);
  await page.route(
    url => url.pathname.endsWith('/archive'),
    async route => {
      const { searchParams } = new URL(route.request().url());
      if (searchParams.has('cacheOnly')) {
        if (!searchParams.has('date')) {
          cacheLookups++;
          cacheStarted.resolve();
          await turned;
        }
        if (cacheMissing)
          return route.fulfill({ json: { date: null, days: [], clips: [], catalogStatus: 'miss', catalogScope } });
      } else {
        physicalLookups++;
        if (searchParams.has('refresh')) {
          if (failRefresh) {
            failRefresh = false;
            return route.fulfill({ status: 503, json: { error: 'cameraUnavailable' } });
          }
          cacheMissing = false;
        }
      }
      const at = Number(searchParams.get('at'));
      if (at) lookupInstants.push(at);
      const day =
        searchParams.get('date') ||
        (at ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(at * 1000)) : dates[1]);
      const dayClips = day === dates[0] ? clips.slice(1) : day === dates[1] ? clips.slice(0, 1) : [];
      return route.fulfill({
        json: {
          date: day,
          days: dates,
          clips: dayClips,
          checkedAt: new Date().toISOString(),
          catalogScope,
          catalogStatus: searchParams.has('cacheOnly') ? cacheStatus : 'complete',
          timeZone: 'Asia/Jerusalem',
          match: dayClips.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
          next: clips.find(clip => clip.start > at) ?? null,
        },
      });
    },
  );
  const recordings = await routeRecordings(page, async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const start = Number(pathname.split('/').pop());
    if (searchParams.has('download')) {
      if (route.request().method() !== 'POST')
        return route.fulfill({
          body: file,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Disposition': 'attachment; filename="fixture.mp4"',
          },
        });
      exports++;
      assert.ok(clips.some(clip => clip.start === start));
      assert.equal(searchParams.get('duration'), '2');
      if (!allowed) {
        assert.equal(searchParams.get('cached'), '1');
        return route.fulfill({ status: 409, json: { error: 'exportNeedsReader' } });
      }
      assert.equal(searchParams.has('cached'), false);
      if (exportGate) {
        exportStarted.resolve();
        await exportGate.promise;
      }
      return route.fulfill({ contentType: 'application/x-ndjson', body: '{"ready":true}\n' }).catch(() => {});
    }
    const continuous = searchParams.get('continuous') === '1';
    media.push({ start, continuous });
    if (failMedia) {
      failMedia--;
      return route.fulfill({ status: 503, json: { error: 'cameraUnavailable' } });
    }
    if (!continuous && holdBoundedRead) await holdBoundedRead;
    const report = { start, speed: 1, firstMs: 0, lastMs: shortTail ? 1600 : 1960, maxGapMs: 40, reason: 'finished' };
    return route
      .fulfill({
        body: Buffer.concat([packet('M', file), packet('A', Buffer.from(JSON.stringify(report))), packet('X')]),
        headers: { 'X-Camera-Video-Type': 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"' },
      })
      .catch(() => {});
  });
  // After the recordings, so that a page closes its hold of the camera here and not in the stand-in of Playwright.
  await page.addInitScript(() => {
    if (window !== top) return;
    window.reviewSessions = 0;
    class Lease extends EventTarget {
      open = true;
      constructor() {
        super();
        window.reviewSessions++;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: '{"type":"ready"}' })));
      }
      close() {
        if (!this.open) return;
        this.open = false;
        window.reviewSessions--;
        this.dispatchEvent(new Event('close'));
      }
    }
    window.WebSocket = new Proxy(window.WebSocket, {
      construct(Socket, args) {
        return new URL(args[0]).searchParams.get('mode') === 'archive' ? new Lease() : new Socket(...args);
      },
    });
    if (window === top)
      localStorage.setItem(
        'camera-hub.layout.v1',
        JSON.stringify({ engine: 'go2rtc', enginePreferenceVersion: 1, policy: 'keep', groupRooms: false }),
      );
  });

  try {
    await page.goto(origin + '/cameras/');
    const firstMenuOpen = await page.locator('.view-settings > summary').evaluate(summary => {
      const panel = summary.nextElementSibling;
      const anchor = summary.getBoundingClientRect();
      summary.click();
      const first = panel.getBoundingClientRect();
      const width = Math.min(320, innerWidth - 24);
      return {
        actual: [first.left, first.top, first.width, getComputedStyle(panel).visibility],
        expected: [
          Math.max(12, Math.min(anchor.left, innerWidth - width - 12)),
          Math.min(anchor.bottom + 8, Math.max(12, innerHeight - 140)),
          width,
          'visible',
        ],
      };
    });
    assert.deepEqual(firstMenuOpen.actual, firstMenuOpen.expected, 'the first open is positioned in the click task');
    const shortcutPanel = page.locator('#home-shortcut-settings');
    const shortcutSummary = shortcutPanel.locator(':scope > summary');
    await shortcutSummary.waitFor();
    assert.equal(await page.locator('.view-settings > summary').count(), 1);
    await shortcutSummary.click();
    const shortcutChoice = shortcutPanel.getByLabel('מצלמת בדיקה 0', { exact: true });
    await shortcutChoice.waitFor();
    const selectedBefore = await shortcutChoice.isChecked();
    const readSelection = () => page.evaluate(async () => (await import('/assets/home-shortcuts.js')).readShortcuts());
    const originalSelection = await readSelection();
    await shortcutChoice.setChecked(!selectedBefore);
    assert.equal((await readSelection()).includes(cameraId), !selectedBefore);
    assert.equal(await page.locator('.view-settings').evaluate(panel => panel.open), true);
    await shortcutChoice.setChecked(selectedBefore);
    assert.deepEqual(await readSelection(), originalSelection);
    await shortcutSummary.click();
    assert.equal(await shortcutPanel.evaluate(panel => panel.open), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.view-settings').evaluate(panel => panel.open), false);
    const scrub = await page.evaluate(async at => {
      const { archiveExport } = await import('/assets/archive-export.js');
      const selections = [];
      const slider = Object.assign(document.createElement('input'), { type: 'range' });
      const strip = archiveExport({
        range: slider,
        show: () => undefined,
        play: (clip, timestamp) => selections.push({ clip, timestamp }),
      });
      const a = { start: at, duration: 2 },
        b = { start: at + 2, duration: 4 };
      strip.select(a, at, {});
      slider.value = '1';
      slider.dispatchEvent(new Event('input'));
      strip.select(b, b.start, {});
      slider.dispatchEvent(new Event('change'));
      return selections;
    }, begin);
    assert.deepEqual(
      scrub,
      [{ clip: clips[0], timestamp: begin + 1 }],
      'scrubbing commits against the same clip after automatic rollover',
    );
    const observer = await context.newPage();
    await observer.route('**/fixture-claim-observer', route => route.fulfill({ body: '<!doctype html>' }));
    await observer.goto(origin + '/fixture-claim-observer');
    await observer.evaluate(() => {
      const channel = new BroadcastChannel('camera-hub-archive');
      window.archiveClaims = [];
      channel.onmessage = event => {
        if (event.data?.owner) window.archiveClaims.push(event.data.group ?? null);
      };
    });
    await page.bringToFront();
    await page.goto(origin + '/cameras/recordings/?camera=' + cameraId + '&at=' + begin);
    const video = page.locator('.archive-screen video');
    await video.waitFor({ state: 'visible' });
    const original = await video.elementHandle();
    await screenshot('recordings');
    await clickTransient(page, page.getByRole('button', { name: 'מסך מלא', exact: true }));
    const review = page.locator('.review-video.viewer-fullscreen');
    await review.waitFor();
    await assertViewport(review.locator('.archive-screen'));
    assert.equal(await review.locator('.archive-overlay').isVisible(), false);
    assert.equal(await review.locator('.archive-screen > .recording-controls .recording-play').isVisible(), true);
    const fullscreenIcon = await review.locator('.archive-fullscreen use').getAttribute('href');
    assert.equal(new URL(fullscreenIcon, page.url()).href, origin + '/assets/icons.svg#contract-diagonal');
    assert.equal(await page.locator('.archive-export').isVisible(), false);
    assert.equal(await video.evaluate((node, prior) => node === prior, original), true);
    await screenshot('recordings-fullscreen');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    const colors = await page.locator('.recording-speed').evaluate(select => {
      const { color, backgroundColor } = getComputedStyle(select);
      const lightness = rgb =>
        rgb
          .match(/\d+/g)
          .slice(0, 3)
          .map(Number)
          .reduce((sum, value, i) => {
            const s = value / 255;
            return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
          }, 0);
      const channels = [lightness(color), lightness(backgroundColor)].sort((a, b) => b - a);
      return (channels[0] + 0.05) / (channels[1] + 0.05);
    });
    await review.locator('.archive-timeline-trigger').click();
    await page.locator('.archive-gap-next').waitFor();
    assert.equal(
      await page.locator('#review-date').inputValue(),
      dates[0],
      'automatic midnight continuation updates the unedited form',
    );
    assert.equal(await page.evaluate(() => window.reviewSessions), 0, 'a terminal gap releases the review session');
    await observer.waitForFunction(
      group => window.archiveClaims.includes(group) && window.archiveClaims.at(-1) === null,
      group,
    );
    assert.deepEqual(
      media,
      clips.slice(0, 3).map(({ start }) => ({ start, continuous: true })),
    );
    assert.equal(await page.locator('select.day-rail-dates').inputValue(), '2026-11-26');
    await clickTransient(page, page.getByRole('button', { name: 'צא ממסך מלא' }));

    // A short hole in the list is passed over by itself, and the viewer is told so.
    clips.splice(3, 0, { start: begin + 10, duration: 2 });
    const beforeHole = media.length;
    await page.goto(origin + '/cameras/recordings/?camera=' + cameraId + '&at=' + (begin + 4));
    const skipNotice = page.locator('.archive-time-preview').getByText('אין הקלטה במשך 4 שניות. ממשיכים מ־00:00:08.');
    await skipNotice.waitFor();
    await page.locator('.archive-gap-next').waitFor();
    assert.equal(await skipNotice.count(), 0, 'the notice leaves with the read it described');
    assert.deepEqual(
      media.slice(beforeHole).map(read => read.start),
      [begin + 4, begin + 10],
      'the next recording opens once, and a long hole still waits for the viewer',
    );
    clips.splice(3, 1);

    // A source-reported short tail stops in the media player without a second catalogue lookup.
    shortTail = true;
    await page.goto(origin + '/cameras/recordings/?camera=' + cameraId + '&at=' + begin);
    await page
      .locator('.archive-navigation-status')
      .getByText(/קטע חלקי/)
      .waitFor();
    await video.waitFor();
    assert.equal(
      await page.evaluate(() => window.reviewSessions),
      0,
      'a short-tail boundary releases the review session',
    );
    await observer.waitForFunction(
      group => window.archiveClaims.includes(group) && window.archiveClaims.at(-1) === null,
      group,
    );
    await observer.close();
    shortTail = false;

    await page.goto(origin + '/cameras/recordings/?camera=' + cameraId + '&at=' + begin);
    let finishRead;
    holdBoundedRead = new Promise(resolve => {
      finishRead = resolve;
    });
    await page.locator('.archive-clip-play').click();
    await page.getByRole('button', { name: 'הורדת קטע' }).click();
    await page.locator('.archive-export-confirm').waitFor();
    assert.equal(exports, 1);
    allowed = true;
    const download = page.waitForEvent('download');
    await page.locator('.archive-export-prepare').click();
    await download;
    finishRead();
    holdBoundedRead = undefined;
    await page.locator('.archive-clip-continue').waitFor();
    assert.equal(media.at(-1).continuous, false);
    assert.equal(media.at(-1).start, begin);
    const boundedRequests = media.length;
    await page.waitForFunction(() => document.querySelector('.archive-screen video').ended);
    assert.equal(media.length, boundedRequests);

    // A held physical export can't restore its snapshot after the user browses another day.
    await page.goto(origin + '/cameras/recordings/?camera=' + cameraId + '&at=' + begin);
    const oldRead = Promise.withResolvers();
    holdBoundedRead = oldRead.promise;
    allowed = false;
    await page.locator('.archive-clip-play').click();
    await page.getByRole('button', { name: 'הורדת קטע' }).click();
    await page.locator('.archive-export-confirm').waitFor();
    allowed = true;
    exportGate = Promise.withResolvers();
    exportStarted = Promise.withResolvers();
    await page.locator('.archive-export-prepare').click();
    await Promise.race([
      exportStarted.promise,
      delay(8000, undefined, { ref: false }).then(() => {
        throw new Error('Physical export did not start.');
      }),
    ]);
    const newAt = begin + 2;
    const nextMedia = recordings.read(newAt);
    const beforeBurst = lookupInstants.length;
    await page.locator('#review-show').evaluate(button => {
      const date = document.querySelector('#review-date');
      const time = document.querySelector('#review-time');
      for (let i = 0; i < 100; i++) {
        date.value = i % 2 ? '2026-11-26' : '2026-11-25';
        time.value = i % 2 ? '00:00:00' : '23:59:58';
        button.click();
      }
    });
    await nextMedia;
    assert.deepEqual(lookupInstants.slice(beforeBurst), [newAt]);
    exportGate.resolve();
    oldRead.resolve();
    holdBoundedRead = exportGate = undefined;
    assert.equal(downloads, 1);
    assert.equal(new URL(page.url()).searchParams.get('at'), String(newAt));
    assert.equal(await page.locator('.archive-clip-continue').isVisible(), false);

    await page.goto(origin + '/cameras/');
    const tile = page.locator('.camera-card[data-id="' + cameraId + '"]');
    const peer = page.locator('.camera-card[data-id="' + peerId + '"]');
    const rooms = page.getByRole('navigation', { name: 'חדרי מצלמות' });
    assert.equal(await rooms.getByRole('button', { name: 'הכל', exact: true }).getAttribute('aria-pressed'), 'true');
    await rooms.getByRole('button', { name: 'חצר', exact: true }).click();
    assert.equal(await tile.isVisible(), false);
    assert.equal(await peer.isVisible(), true);
    await rooms.getByRole('button', { name: 'הכל', exact: true }).click();
    assert.equal(
      await page
        .locator('#start-all, #stop-all, #open-recordings')
        .allTextContents()
        .then(strs => strs.join('').trim()),
      '',
    );
    const clickControl = async name => {
      // Reveal the controls at the top of the picture, above the timeline.
      await tile.hover({ position: { x: 12, y: 8 } });
      await tile.locator(`[data-action="${name}"]`).click();
    };
    for (const card of [tile, peer]) {
      await card.locator('[data-action=play]').click();
      await card.locator('.video-layer video').waitFor();
    }
    const liveVideo = await tile.locator('.video-layer video').elementHandle();
    const peerVideo = await peer.locator('.video-layer video').elementHandle();
    const before = physicalLookups;
    const liveScreen = tile.locator('.tile-screen');
    const dock = tile.locator('.archive-overlay');
    const trigger = tile.locator('.archive-timeline-trigger');
    const compactHeight = (await tile.boundingBox()).height;
    await trigger.hover();
    await Promise.race([
      cacheStarted.promise,
      delay(8000, undefined, { ref: false }).then(() => {
        throw new Error('Hovering the compact timeline did not request the cached catalogue.');
      }),
    ]);
    await dock.waitFor();
    assert.equal((await tile.boundingBox()).height, compactHeight);
    assert.equal(
      await dock.evaluate(panel => {
        const bounds = panel.getBoundingClientRect();
        const card = panel.closest('.camera-card');
        const picture = card.querySelector('.tile-screen').getBoundingClientRect();
        const handle = card.querySelector('.archive-timeline-trigger').getBoundingClientRect();
        return (
          bounds.left === picture.left &&
          bounds.right === picture.right &&
          bounds.top >= picture.top &&
          (bounds.bottom === picture.bottom || bounds.bottom === handle.top)
        );
      }),
      true,
      'the timeline overlays the compact picture without extending the tile',
    );
    releaseCatalog();
    await tile
      .locator('.archive-navigation-status')
      .filter({ hasText: 'רשימת ההקלטות עדיין אינה זמינה' })
      .waitFor({ state: 'attached' });
    assert.equal(
      await dock.locator('.day-rail-track').isVisible(),
      false,
      'a cache miss must not show a useless ruler',
    );
    assert.equal(await tile.locator('.camera-archive-load').isVisible(), true);
    assert.ok((await dock.boundingBox()).height <= 60, 'the unloaded dock must remain minimal');
    await page.mouse.move(0, 0);
    await dock.waitFor({ state: 'hidden' });
    const beforeFullscreen = await liveVideo.evaluate(video => video.currentTime);
    await clickControl('fullscreen');
    assert.equal(await tile.locator('.video-layer video').evaluate((node, prior) => node === prior, liveVideo), true);
    await page.waitForFunction(({ video, at }) => video.currentTime > at + 0.05, {
      video: liveVideo,
      at: beforeFullscreen,
    });
    assert.equal(cacheLookups, 1);
    assert.equal(physicalLookups, before);
    await assertViewport(liveScreen);
    assert.equal(await dock.isVisible(), false);
    await liveScreen.hover();
    const sound = tile.locator('[data-action=sound]');
    await sound.hover();
    assert.equal(await dock.isVisible(), false);
    await trigger.hover();
    await dock.waitFor();
    assert.equal(await dock.locator('.day-rail-track').isVisible(), false);
    const soundBounds = await sound.boundingBox();
    const dockBounds = await dock.boundingBox();
    assert.ok(soundBounds.y + soundBounds.height <= dockBounds.y, 'sound stays above the overlay');
    assert.equal(
      await dock.evaluate(panel => {
        const bounds = panel.getBoundingClientRect();
        return (
          bounds.left === 0 &&
          bounds.right === innerWidth &&
          bounds.bottom === innerHeight &&
          bounds.height <= 60 &&
          panel.scrollWidth <= panel.clientWidth + 1 &&
          panel.scrollHeight <= panel.clientHeight + 1
        );
      }),
      true,
      'the unloaded dock is short and has no scrolling',
    );
    await page.mouse.move(soundBounds.x + soundBounds.width / 2, soundBounds.y + soundBounds.height / 2);
    await dock.waitFor({ state: 'hidden' });
    await trigger.click();
    const infoSummary = tile.locator('.camera-archive-information > summary');
    await infoSummary.click();
    await tile.locator('.camera-archive-popover:popover-open').waitFor();
    await tile.locator('.camera-archive-calendar summary').click();
    await tile.getByLabel('יום הקלטה', { exact: true }).waitFor();
    await tile.locator('.camera-archive-calendar summary').click();
    await infoSummary.click();
    assert.equal(await tile.locator('[data-action=archive]').count(), 0);
    await assertViewport(liveScreen);
    const originalFullscreen = await page.evaluateHandle(() => document.fullscreenElement);
    await tile.locator('.camera-archive-load').click();
    assert.deepEqual(dialogs, [], 'catalogue access must stay inside the fullscreen workspace');
    assert.ok(colors >= 4.5, 'the fullscreen speed control needs readable text in the light theme');
    await tile
      .locator('.camera-archive-alert')
      .filter({ hasText: /החיבור למצלמה הסתיים/ })
      .waitFor();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();
    const refreshed = page.waitForResponse(
      response => new URL(response.url()).searchParams.has('refresh') && response.ok(),
    );
    await tile.locator('.camera-archive-load').click();
    await refreshed;
    const track = tile.locator('.day-rail-track input');
    await track.waitFor();
    assert.equal(
      await tile.locator('.video-layer video').evaluate((node, prior) => node === prior, liveVideo),
      true,
      'the live picture goes on while the card is read',
    );
    assert.equal(
      await dock.evaluate(panel => {
        const row = panel.querySelector('.camera-archive-actions');
        const ruler = panel.querySelector('.day-rail-track');
        const bounds = panel.getBoundingClientRect();
        return (
          bounds.height <= 100 &&
          row.scrollWidth <= row.clientWidth + 1 &&
          ruler.getBoundingClientRect().bottom <= bounds.bottom &&
          getComputedStyle(panel).overflow === 'visible'
        );
      }),
      true,
      'loaded fullscreen dock uses a compact, non-scrolling ruler and toolbar',
    );
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();
    assert.equal(await page.evaluate(original => document.fullscreenElement === original, originalFullscreen), true);
    const refreshControl = tile.locator('.camera-archive-load');
    assert.equal(await refreshControl.isVisible(), true, 'refresh remains available even with a complete catalogue');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await refreshControl.hover();
    await refreshControl.evaluate(button => Promise.all(button.getAnimations().map(animation => animation.finished)));
    const refreshColors = await refreshControl.evaluate(button => {
      const { color, backgroundColor } = getComputedStyle(button);
      return [color, backgroundColor];
    });
    assert.deepEqual(refreshColors, ['rgb(255, 255, 255)', 'rgb(55, 65, 75)']);
    const recentLive = await tile.locator('.video-layer video').elementHandle();
    const readsBeforeFocus = physicalLookups;
    const refreshCache = async () => {
      const response = page.waitForResponse(reply => new URL(reply.url()).searchParams.has('cacheOnly'));
      await page.evaluate(() => {
        const now = Date.now();
        Date.now = () => now + 61000;
        window.dispatchEvent(new Event('focus'));
      });
      await response;
      await tile
        .locator('.camera-archive-catalog-info')
        .filter({ hasText: /רשימה שמורה/ })
        .waitFor({ state: 'attached' });
    };
    cacheStatus = 'stale';
    await refreshCache();
    cacheMissing = true;
    await refreshCache();
    cacheStatus = 'complete';
    cacheMissing = false;
    assert.equal(await tile.locator('select.day-rail-dates option').count(), 2);
    assert.equal(await tile.locator('.video-layer video').evaluate((node, prior) => node === prior, recentLive), true);
    assert.equal(physicalLookups, readsBeforeFocus);
    // One lost read is opened again at the same moment without the viewer.
    failMedia = 1;
    const beforeLoss = media.length;
    await track.evaluate((input, at) => {
      input.value = at;
      input.dispatchEvent(new Event('change'));
    }, begin);
    await tile.locator('.archive-screen video').waitFor();
    assert.deepEqual(
      media.slice(beforeLoss, beforeLoss + 2).map(read => read.start),
      [begin, begin],
    );
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();
    // A fault that stays in one place is reported after the bounded attempts.
    failMedia = 4;
    await track.evaluate((input, at) => {
      input.value = at;
      input.dispatchEvent(new Event('change'));
    }, begin);
    await tile
      .locator('.camera-archive-alert')
      .filter({ hasText: /החיבור למצלמה הסתיים/ })
      .waitFor();
    await tile.locator('.camera-archive-mode').getByText('הקלטות', { exact: true }).waitFor();
    await page.waitForFunction(() => window.reviewSessions === 0);
    assert.equal(await tile.locator('.video-layer video').count(), 0);
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();
    await screenshot('camera-live-fullscreen');
    await track.evaluate((input, at) => {
      input.value = at;
      input.dispatchEvent(new Event('change'));
    }, begin);
    await tile
      .locator('.archive-screen video')
      .waitFor()
      .catch(async error => {
        console.error(
          await tile.evaluate(card => {
            const video = card.querySelector('.archive-screen video');
            return {
              phase: card.querySelector('.camera-archive-mode').textContent,
              navigation: card.querySelector('.archive-navigation-status').textContent,
              player: card.querySelector('.archive-player-status').textContent,
              ready: video.readyState,
              error: video.error?.message,
              at: video.currentTime,
              range: video.buffered.length && video.buffered.end(0),
            };
          }),
          media.slice(-5),
          errors,
        );
        throw error;
      });
    assert.equal(await tile.locator('.camera-archive-mode').textContent(), 'הקלטות');
    assert.equal(await tile.locator('.archive-screen').evaluate(node => getComputedStyle(node).touchAction), 'none');
    const cardSpeed = tile.locator('.recording-speed');
    assert.equal(
      await cardSpeed.evaluate(control => {
        const audio = control.parentElement.querySelector('.recording-audio');
        const capture = control.parentElement.querySelector('.recording-capture');
        const speedBox = control.getBoundingClientRect();
        const audioBox = audio.getBoundingClientRect();
        const captureBox = capture.getBoundingClientRect();
        return (
          captureBox.height > 0 &&
          captureBox.bottom <= speedBox.top &&
          speedBox.bottom <= audioBox.top &&
          captureBox.left === speedBox.left &&
          speedBox.left === audioBox.left &&
          speedBox.width === audioBox.width
        );
      }),
      true,
    );
    await clickTransient(page, cardSpeed);
    const cardSpeedMenu = tile.locator('.recording-speed-menu');
    await cardSpeedMenu.waitFor();
    assert.equal(
      await cardSpeedMenu.evaluate(menu => {
        return [...menu.children].every(option => {
          const { left, top, width, height } = option.getBoundingClientRect();
          return document.elementFromPoint(left + width / 2, top + height / 2) === option;
        });
      }),
      true,
    );
    await screenshot('camera-archive-speed-menu');
    await page.keyboard.press('Escape');
    await cardSpeedMenu.waitFor({ state: 'hidden' });
    assert.equal(await cardSpeed.evaluate(button => button === document.activeElement), true);
    await screenshot('camera-archive-fullscreen');
    assert.equal(await tile.locator('.archive-export, .archive-download').count(), 0);
    assert.equal(await tile.evaluate(card => card.classList.contains('viewer-fullscreen')), true);
    assert.equal(await peer.locator('.video-layer video').evaluate((node, prior) => node === prior, peerVideo), true);
    if (await tile.locator('.archive-screen video').evaluate(video => video.muted))
      await clickTransient(page, tile.locator('.recording-audio'));
    await tile.locator('.recording-volume').fill('43');
    await trigger.focus();
    await page.keyboard.press('Escape');
    await dock.waitFor({ state: 'hidden' });
    const archivePicture = tile.locator('.archive-screen video');
    await clickTransient(page, tile.locator('.recording-play'));
    await page.waitForFunction(video => video.paused, await archivePicture.elementHandle());
    const fullPlayback = await archivePicture.elementHandle();
    const fullTime = await fullPlayback.evaluate(video => video.currentTime);
    const fullRequests = media.length;
    await clickControl('fullscreen');
    await trigger.hover();
    await dock.waitFor();
    assert.equal(await archivePicture.evaluate((video, prior) => video === prior && video.paused, fullPlayback), true);
    assert.equal(await archivePicture.evaluate(video => video.currentTime), fullTime);
    assert.equal(media.length, fullRequests);
    await page.locator('.camera-card.viewer-fullscreen').waitFor({ state: 'detached' });
    items[1].features.recordings = true;
    await page.locator('#refresh').click();
    await peer.locator('.archive-timeline-trigger').waitFor();
    await peer.hover({ position: { x: 12, y: 8 } });
    await peer.locator('[data-action="fullscreen"]').click();
    await page.locator('.camera-card.viewer-fullscreen[data-id="' + peerId + '"]').waitFor();
    await clickTransient(page, peer.locator('[data-action="fullscreen"]'));
    await page.locator('.camera-card.viewer-fullscreen').waitFor({ state: 'detached' });
    assert.equal(await archivePicture.evaluate((video, prior) => video === prior && video.paused, fullPlayback), true);
    assert.equal(await archivePicture.evaluate(video => video.currentTime), fullTime);
    assert.equal(media.length, fullRequests, 'switching fullscreen cameras does not reopen the recording');
    items[1].features.recordings = false;
    await page.locator('#refresh').click();
    await peer.locator('.archive-timeline-trigger').waitFor({ state: 'hidden' });
    await trigger.hover();
    await dock.waitFor();
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();

    // Keep the transport reachable with the timeline pinned in a narrow card.
    const columns = page.locator('#columns');
    const savedColumns = await columns.inputValue();
    await columns.selectOption('4');
    await trigger.click();
    await dock.waitFor();
    assert.ok((await tile.boundingBox()).width < 270);
    const actionStack = tile.locator('.tile-action-stack');
    const actionLeft = (await actionStack.boundingBox()).x;
    await track.evaluate((input, at) => {
      input.value = at;
      input.dispatchEvent(new Event('change'));
    }, begin);
    await archivePicture.waitFor();
    await page.waitForFunction(video => !video.paused && video.currentTime > 0, await archivePicture.elementHandle());
    assert.equal(
      await tile.locator('.archive-screen').evaluate(node => {
        const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 });
        node.dispatchEvent(event);
        return (
          !event.defaultPrevented &&
          getComputedStyle(node).touchAction === 'auto' &&
          !node.querySelector('video').style.transform
        );
      }),
      true,
      'compact archive must leave scroll and page gestures to the browser',
    );
    assert.equal(
      await dock.evaluate(overlay => {
        const { top, bottom } = overlay.getBoundingClientRect();
        const labels = [...overlay.querySelectorAll('.day-tick-label')].map(label => label.getBoundingClientRect());
        return (
          labels.length > 1 &&
          labels.every(
            (bounds, index) =>
              bounds.top >= top && bounds.bottom <= bottom && (index === 0 || bounds.left > labels[index - 1].right),
          )
        );
      }),
      true,
      'hour labels should fit the compact scrollport without overlapping',
    );
    assert.equal(
      await dock.evaluate(overlay => {
        const summary = overlay.querySelector('.archive-person-events summary').getBoundingClientRect();
        const ruler = overlay.querySelector('.day-rail-ticks').getBoundingClientRect();
        return (
          summary.height > 0 &&
          summary.bottom <= ruler.top &&
          summary.width === summary.height &&
          overlay.querySelector('.camera-archive-actions').scrollWidth <=
            overlay.querySelector('.camera-archive-actions').clientWidth + 1 &&
          overlay.getBoundingClientRect().height <= 90
        );
      }),
      true,
      'the events icon shares the command row above the ruler without overflow',
    );
    await screenshot('camera-archive-compact-timeline');
    await trigger.hover({ position: { x: 10, y: 4 } });
    await page.waitForFunction(
      card => getComputedStyle(card.querySelector('.recording-controls')).opacity === '1',
      await tile.elementHandle(),
    );
    assert.equal(
      await tile.evaluate(card => {
        const timeline = card.querySelector('.archive-overlay').getBoundingClientRect();
        const more = card.querySelector('.action-more');
        const fullscreen = card.querySelector('.action-fullscreen');
        const upper = [more, fullscreen].map(button => button.getBoundingClientRect());
        const buttons = [...card.querySelectorAll('.recording-controls .icon-button:not([hidden])')];
        return (
          upper[0].width > 0 &&
          upper[1].left >= upper[0].right &&
          upper[0].top === upper[1].top &&
          upper.every(({ left, top, width, height }, index) =>
            [more, fullscreen][index].contains(document.elementFromPoint(left + width / 2, top + height / 2)),
          ) &&
          buttons.length === 4 &&
          buttons.every(button => {
            const { left, right, top, height, width } = button.getBoundingClientRect();
            return (
              top >= upper[0].bottom &&
              right <= timeline.left &&
              button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
            );
          })
        );
      }),
      true,
      'the top action row and all four transport buttons should be clickable without overlapping',
    );
    assert.equal(
      (await actionStack.boundingBox()).x,
      actionLeft,
      'the recording should keep the action row at the live left inset',
    );
    await clickTransient(page, cardSpeed);
    await cardSpeedMenu.waitFor();
    assert.deepEqual(await cardSpeedMenu.getByRole('button').allTextContents(), ['0.5×', '1×', '4×', '16×']);
    for (const option of await cardSpeedMenu.getByRole('button').all()) await option.click({ trial: true });
    await screenshot('camera-archive-compact-speed-menu');
    await cardSpeedMenu.getByRole('button', { name: '1×', exact: true }).click();
    await cardSpeedMenu.waitFor({ state: 'hidden' });
    await dock.waitFor();
    await clickTransient(page, tile.getByRole('button', { name: 'השהה', exact: true }));
    await tile.getByRole('button', { name: 'נגן', exact: true }).waitFor();
    await page.waitForFunction(video => video.paused, await archivePicture.elementHandle());
    const compactPlayback = await archivePicture.elementHandle();
    const compactTime = await compactPlayback.evaluate(video => video.currentTime);
    const compactRequests = media.length;
    if (await dock.isVisible()) {
      await trigger.press('Escape');
      await dock.waitFor({ state: 'hidden' });
    }
    await columns.selectOption(savedColumns);
    await clickControl('fullscreen');
    await page.locator('.camera-card.viewer-fullscreen').waitFor();
    assert.equal(
      await archivePicture.evaluate((video, prior) => video === prior && video.paused, compactPlayback),
      true,
    );
    assert.equal(await archivePicture.evaluate(video => video.currentTime), compactTime);
    assert.equal(media.length, compactRequests);
    await clickTransient(page, tile.locator('.recording-play'));
    await page.waitForFunction(({ video, at }) => !video.paused && video.currentTime > at, {
      video: compactPlayback,
      at: compactTime,
    });
    await trigger.click();
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();
    assert.deepEqual(await tile.locator('.video-layer video').evaluate(video => [video.muted, video.volume]), [
      false,
      0.43,
    ]);
    assert.equal(await peer.locator('.video-layer video').evaluate((node, prior) => node === prior, peerVideo), true);
    assert.equal(await page.locator('#camera-archive').evaluate(dialog => dialog.open), false);

    const eventsPanel = tile.locator('.archive-person-events');
    await trigger.hover();
    await eventsPanel.locator('summary').click();
    const firstEventRead = media.length;
    await eventsPanel.getByRole('button', { name: /23:59:58.*אדם/ }).click();
    await eventsPanel.locator('summary').click();
    await archivePicture.waitFor();
    await tile.locator('.archive-gap-next').waitFor();
    const eventReads = media.slice(firstEventRead);
    assert.ok(eventReads.length >= 2 && eventReads.every(read => read.continuous));
    assert.equal(eventReads[1].start, eventReads[0].start + 2);
    assert.equal(lookupInstants.at(-1), begin + 6);
    assert.equal(await tile.locator('.camera-archive-mode').textContent(), 'הקלטות');
    assert.equal(await tile.locator('.video-layer video').count(), 0);
    await page.waitForFunction(() => window.reviewSessions === 0);
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();

    await clickControl('fullscreen');
    await trigger.hover();
    await infoSummary.click();
    await tile.locator('.camera-archive-popover:popover-open').waitFor();
    await tile.locator('.camera-archive-calendar summary').click();
    await tile.getByLabel('יום הקלטה', { exact: true }).fill(dates[0]);
    const earlier = tile.getByRole('button', { name: 'אירוע האדם הקודם' });
    const later = tile.getByRole('button', { name: 'אירוע האדם הבא' });
    await tile.locator('.day-rail-person').nth(1).waitFor();
    assert.equal(await earlier.isEnabled(), true);
    assert.equal(await later.isDisabled(), true);
    const ruler = tile.locator('.day-rail-ticks');
    assert.equal(await ruler.locator('.day-tick-hour').count(), 24);
    assert.equal(await ruler.locator('.day-tick-half').count(), 24);
    assert.equal(await ruler.locator('.day-tick-quarter').count(), 48);
    assert.equal(
      await ruler.evaluate(scale => {
        const bounds = scale.getBoundingClientRect();
        const summary = scale
          .closest('.camera-archive-dock')
          .querySelector('.archive-person-events summary')
          .getBoundingClientRect();
        return (
          summary.bottom <= bounds.top &&
          [...scale.querySelectorAll('.day-tick-label')].every(caption => {
            const { top, bottom } = caption.getBoundingClientRect();
            return top >= bounds.top && bottom <= bounds.bottom;
          })
        );
      }),
      true,
    );
    await earlier.click();
    await track.and(tile.locator('input[aria-valuetext="00:00:58"]')).waitFor();
    await earlier.click();
    await track.and(tile.locator('input[aria-valuetext="00:00:00"]')).waitFor();
    await later.click();
    await track.and(tile.locator('input[aria-valuetext="00:00:58"]')).waitFor();
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.camera-archive-mode').getByText('חי', { exact: true }).waitFor();
    await infoSummary.click();
    await tile.locator('.camera-archive-popover:popover-open').waitFor();
    await tile.locator('.camera-archive-browse').click();
    const dialog = page.locator('#camera-archive');
    await dialog.locator('.archive-close:focus').waitFor();
    await dialog.locator('.archive-newer:enabled').click();
    await dialog.locator('.archive-list button').nth(2).waitFor();
    await dialog.locator('.archive-list button').first().click();
    const count = media.length;
    await dialog.locator('.archive-export').waitFor();
    assert.equal(media.length, count);
    await dialog.locator('.archive-clip-play').click();
    await dialog.locator('.archive-screen video').waitFor();
    assert.equal(media.at(-1).continuous, false);
    const archiveVideo = await dialog.locator('.archive-screen video').elementHandle();
    await screenshot('camera-recordings');
    await clickTransient(page, dialog.locator('.archive-fullscreen'));
    assert.equal(await dialog.locator('.archive-export').isVisible(), false);
    assert.equal(
      await dialog.locator('.archive-screen video').evaluate((node, prior) => node === prior, archiveVideo),
      true,
    );
    await screenshot('camera-recordings-fullscreen');
    await clickTransient(page, dialog.locator('.archive-fullscreen'));

    // Start another media read and hold it until a physical export suspends it.
    await dialog.locator('.archive-list button').nth(1).click();
    const pendingMedia = Promise.withResolvers();
    holdBoundedRead = pendingMedia.promise;
    const readStarted = recordings.read();
    await dialog.locator('.archive-clip-play').click();
    await readStarted;
    allowed = false;
    await dialog.locator('.archive-download').click();
    await dialog.locator('.archive-export-confirm').waitFor();
    allowed = true;
    exportStarted = Promise.withResolvers();
    exportGate = Promise.withResolvers();
    await dialog.locator('.archive-export-prepare').click();
    await Promise.race([
      exportStarted.promise,
      delay(8000, undefined, { ref: false }).then(() => {
        throw new Error('Physical modal export did not start.');
      }),
    ]);
    const originalClip = await dialog.locator('.archive-export-stamp').getAttribute('datetime');
    const other = dialog.locator('.archive-list button').first();
    await other.click();
    const selectedClip = await dialog.locator('.archive-export-stamp').getAttribute('datetime');
    assert.notEqual(selectedClip, originalClip);
    exportGate.resolve();
    pendingMedia.resolve();
    holdBoundedRead = exportGate = undefined;
    await dialog.locator('.archive-screen video').waitFor({ timeout: 3500 });
    assert.equal(await dialog.locator('.archive-export-stamp').getAttribute('datetime'), selectedClip);
    assert.equal(
      await dialog.locator('.archive-list button[aria-pressed="true"]').getAttribute('data-start'),
      String(Date.parse(selectedClip) / 1000),
    );
    assert.equal(media.at(-1).start, Date.parse(originalClip) / 1000);
    assert.equal(media.at(-1).continuous, false);
    assert.equal(downloads, 1);
    await dialog.locator('.archive-close').click();

    const focusVideo = await tile.locator('.video-layer video').elementHandle();
    await tile.evaluate(card => {
      card.requestFullscreen = () => Promise.reject(new Error('Fullscreen blocked'));
    });
    await clickControl('fullscreen');
    await page.locator('.camera-card.viewer-fullscreen-fallback').waitFor();
    await assertViewport(liveScreen);
    assert.equal(await tile.locator('.video-layer video').evaluate((node, prior) => node === prior, focusVideo), true);
    await trigger.click();
    await track.waitFor();
    await track.evaluate((input, at) => {
      input.value = at;
      input.dispatchEvent(new Event('change'));
    }, begin);
    await tile.locator('.archive-screen video').waitFor();
    await trigger.focus();
    await page.keyboard.press('Escape');
    await dock.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await page.locator('.camera-card.viewer-fullscreen').waitFor({ state: 'detached' });
    await tile.locator('.archive-screen video').waitFor();
    await trigger.hover();
    await tile.locator('.camera-archive-return').click();
    await tile.locator('.video-layer video').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    releaseCatalog();
    await context.close();
  }
}

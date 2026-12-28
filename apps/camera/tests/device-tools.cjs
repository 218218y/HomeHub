const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { routeRecordings } = require('./archive-channel.cjs');

const origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38737);
const browserPath =
  process.env.BROWSER_PATH ||
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(file => existsSync(file));
const archiveCamera = Number(process.env.CAMERA_ARCHIVE_TEST || 0);
const motorCamera = Number(process.env.CAMERA_MOTOR_TEST || 0);

(async () => {
  const { cameras } = await (await fetch(origin + '/api/cameras')).json();
  const { devices } = await (await fetch(origin + '/api/device-capabilities')).json();
  const motor = motorCamera
    ? devices.find(device => device.id === cameras[motorCamera - 1]?.id && device.move)
    : devices.find(device => device.move);
  const archive = archiveCamera
    ? devices.find(device => device.id === cameras[archiveCamera - 1].id)
    : devices.find(device => device.recordings);
  assert.ok(motor && archive?.recordings);

  const badMove = { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'step' } };
  assert.equal((await fetch(origin + '/api/devices/' + motor.id + '/step', badMove)).status, 403);
  const wrongDirection = {
    ...badMove,
    headers: { ...badMove.headers, Origin: origin },
    body: '{"direction":"diagonal"}',
  };
  assert.equal((await fetch(origin + '/api/devices/' + motor.id + '/step', wrongDirection)).status, 400);
  const prepare = origin + '/api/devices/' + archive.id + '/archive/1700000000?download=1';
  assert.equal((await fetch(prepare, { method: 'POST', headers: { 'X-Camera-Action': 'download' } })).status, 403);
  assert.equal((await fetch(prepare, { method: 'POST', headers: { Origin: origin } })).status, 403);

  const browser = await chromium.launch({
    executablePath: browserPath,
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const archiveConflicts = [];
    page.on('response', response => {
      if (archiveCamera && response.status() === 409 && /\/archive\/\d+/.test(response.url()))
        archiveConflicts.push(409);
    });
    let steps = 0;
    if (!motorCamera)
      await page.route(/\/api\/devices\/[^/]+\/step(?:\?|$)/, async route => {
        steps++;
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), { direction: 'up' });
        await route.fulfill({ json: { sent: true } });
      });
    if (!archiveCamera) {
      await page.route(/\/archive\?/, route => {
        const params = new URL(route.request().url()).searchParams;
        const at = Number(params.get('at'));
        const date =
          params.get('date') ??
          (at
            ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(at * 1000))
            : '2026-11-24');
        const clips = ['2026-11-24', '2026-11-23'].includes(date)
          ? ['05:12', '05:14', '05:16'].map((time, i) => ({
              start: Date.parse(date + 'T' + time + ':00+02:00') / 1000,
              duration: 60,
              event: i !== 1,
            }))
          : [];
        return route.fulfill({
          json: {
            timeZone: 'Asia/Jerusalem',
            date,
            days: ['2026-11-24', '2026-11-23'],
            eventDays: ['2026-11-24', '2026-11-23'],
            clips,
            match: clips.find(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
          },
        });
      });
      await routeRecordings(page, route => route.fulfill({ status: 409, json: { error: 'cameraInUse' } }));
    }

    await page.goto(origin + '/cameras/');
    await page.locator('.view-settings > summary').click();
    await page.locator('#live-engine').selectOption('go2rtc');
    await page.locator('.view-settings > summary').click();
    const tile = id => page.locator('.camera-card[data-id="' + id + '"]');
    await tile(motor.id).locator('.tile-screen').hover();
    assert.equal(await tile(motor.id).locator('.ptz-controls').isVisible(), false);
    await tile(motor.id).locator('[data-action="focus"]').click();
    await tile(motor.id).locator('.ptz-controls').waitFor();
    await tile(motor.id).locator('[data-direction="up"]:enabled').waitFor({ timeout: 22000 });
    if (motorCamera) {
      const video = tile(motor.id).locator('.video-layer video');
      await page.waitForFunction(() => document.querySelector('.is-focused video')?.currentTime > 0.25, null, {
        timeout: 22000,
      });
      const element = await video.elementHandle();
      const count = await element.evaluate(el => el.getVideoPlaybackQuality().totalVideoFrames);
      const step = async direction => {
        const started = Date.now();
        const received = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/step'));
        await tile(motor.id)
          .locator('[data-direction="' + direction + '"]')
          .click();
        const result = await received;
        assert.equal(result.ok(), true);
        assert.ok(new URL(result.url()).searchParams.has('view'));
        return Date.now() - started;
      };
      const firstStep = await step('left');
      try {
        await page.waitForFunction(
          ({ element, count }) => element.isConnected && element.getVideoPlaybackQuality().totalVideoFrames > count + 8,
          { element, count },
          { timeout: 3000 },
        );
      } finally {
        const returnStep = await step('right');
        console.log({
          firstStepMs: firstStep,
          returnStepMs: returnStep,
          sameVideo: await element.evaluate(el => el.isConnected),
        });
      }
    } else {
      await tile(motor.id).locator('[data-direction="up"]').press('ArrowUp');
      await page.waitForFunction(() => !document.querySelector('.is-focused .ptz-controls[aria-busy]'));
      assert.equal(steps, 1);
    }
    if (archive.id !== motor.id) {
      await page.locator('#leave-focus').click();
      assert.equal(await tile(motor.id).locator('.ptz-controls').isVisible(), false);
      await tile(archive.id).locator('.tile-screen').hover();
      await tile(archive.id).locator('[data-action="focus"]').click();
    }
    const liveStarted = Date.now();
    if (archiveCamera)
      await page.waitForFunction(
        id => document.querySelector('.camera-card[data-id="' + id + '"]')?.dataset.state === 'live',
        archive.id,
        { timeout: 25000 },
      );
    const liveMs = Date.now() - liveStarted;
    const liveVideo = archiveCamera && (await tile(archive.id).locator('.video-layer video').elementHandle());
    const catalogStarted = Date.now();
    await tile(archive.id).locator('.tile-screen').hover();
    await tile(archive.id).locator('.archive-timeline-trigger').click();
    await tile(archive.id).locator('.camera-archive-information > summary').click();
    await tile(archive.id).locator('.camera-archive-popover:popover-open').waitFor();
    await tile(archive.id).locator('.camera-archive-browse').click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('.archive-list button').first().waitFor({ timeout: 25000 });
    const catalogMs = Date.now() - catalogStarted;
    assert.equal(await dialog.locator('.archive-timeline button').count(), 24);
    // The single-camera archive is a viewport-sized modal, and fullscreen
    // changes presentation only (the existing player and catalog survive).
    const archiveScreen = dialog.locator('.archive-screen');
    const playbackVideo = await archiveScreen.locator('video').elementHandle();
    const assertViewport = async () =>
      assert.equal(
        await dialog.evaluate(el => {
          const bounds = el.getBoundingClientRect();
          return Math.abs(bounds.width - innerWidth) < 1 && Math.abs(bounds.height - innerHeight) < 1;
        }),
        true,
      );
    await assertViewport();
    assert.equal(await dialog.locator('.archive-day-rail + .archive-export .archive-download').count(), 1);
    assert.equal(await dialog.locator('.day-rail-header .day-rail-clock').count(), 1);
    assert.equal(await dialog.locator('.day-rail-footer, .day-rail-help').count(), 0);
    await archiveScreen.dblclick({ position: { x: 80, y: 70 } });
    await page.waitForFunction(
      () =>
        document.fullscreenElement?.matches('.archive-playback') ||
        document.querySelector('.archive-playback').classList.contains('viewer-fullscreen-fallback'),
    );
    assert.equal(
      await archiveScreen.locator('video').evaluate((video, original) => video === original, playbackVideo),
      true,
    );
    await dialog.getByRole('button', { name: 'צא ממסך מלא' }).click();
    await page.waitForFunction(
      () =>
        !document.fullscreenElement &&
        !document.querySelector('.archive-playback').classList.contains('viewer-fullscreen-fallback'),
    );
    assert.equal(await dialog.isVisible(), true);
    await assertViewport();
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.setViewportSize({ width: 390, height: 720 });
    await assertViewport();
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    if (!archiveCamera) {
      // A blocked Fullscreen API must still provide a viewport-sized player
      // above the modal; Escape exits the player, not the archive session.
      const workspace = dialog.locator('.archive-playback');
      await workspace.evaluate(el => {
        el.requestFullscreen = () => Promise.reject(new Error('Fullscreen blocked'));
      });
      await archiveScreen.dblclick({ position: { x: 80, y: 70 } });
      await page.waitForFunction(() =>
        document.querySelector('.archive-playback').classList.contains('viewer-fullscreen-fallback'),
      );
      assert.equal(
        await archiveScreen.evaluate(el => {
          const bounds = el.getBoundingClientRect();
          return Math.abs(bounds.width - innerWidth) < 1 && Math.abs(bounds.height - innerHeight) < 1;
        }),
        true,
      );
      await page.keyboard.press('Escape');
      await page.waitForFunction(
        () => !document.querySelector('.archive-playback').classList.contains('viewer-fullscreen-fallback'),
      );
      assert.equal(await dialog.isVisible(), true);
      await workspace.evaluate(el => {
        delete el.requestFullscreen;
      });
    }
    if (archiveCamera) {
      await dialog.locator('.archive-older').click();
      const clipStarted = Date.now();
      await dialog.locator('.archive-list button').nth(3).click();
      await dialog.locator('.archive-clip-play').click();
      await page.waitForFunction(
        () => {
          const video = document.querySelector('.archive-screen video');
          return video.videoWidth > 0 && video.currentTime > 1;
        },
        null,
        { timeout: 25000 },
      );
      const duration = await dialog.locator('.recording-total').textContent();
      assert.notEqual(duration, '0:01');
      await page
        .waitForFunction(() => document.querySelector('.archive-screen video').currentTime > 2)
        .catch(async error => {
          console.error(
            await dialog.evaluate(el => {
              const video = el.querySelector('video');
              return {
                playback: video.currentTime,
                preview: el.querySelector('.archive-player-status').textContent,
                buffered: Array.from({ length: video.buffered.length }, (_, i) => [
                  video.buffered.start(i),
                  video.buffered.end(i),
                ]),
              };
            }),
          );
          throw error;
        });
      assert.equal(await dialog.locator('.recording-total').textContent(), duration);
      await dialog.locator('.archive-list button').nth(1).click();
      const last = dialog.locator('.archive-list button').nth(2);
      const start = await last.getAttribute('data-start');
      const requested = page.waitForEvent('websocket', socket => {
        const { searchParams } = new URL(socket.url());
        return searchParams.get('mode') === 'read' && searchParams.get('start') === start;
      });
      await last.click();
      await dialog.locator('.archive-clip-play').click();
      await requested;
      await page.waitForFunction(() => document.querySelector('.archive-screen video').currentTime > 1, null, {
        timeout: 25000,
      });
      console.log({ liveMs, catalogMs, clipPlayingMs: Date.now() - clipStarted });
    } else {
      await dialog.locator('.archive-date').click();
      assert.equal(await dialog.locator('.calendar-days button:not(:disabled)').count(), 2);
      await dialog.locator('[data-date="2026-11-23"]').click();
      await dialog.locator('.archive-events').click();
      assert.equal(await dialog.locator('.archive-list li').count(), 2);
      await dialog.locator('.archive-list button').first().click();
      await dialog.locator('.archive-clip-play').click();
      await dialog.getByText('המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.').waitFor();
      await dialog.locator('.archive-event-older').click();
      await dialog.getByText('המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.').waitFor();
      assert.equal(await dialog.locator('.archive-list button[aria-pressed="true"] time').textContent(), '05:12:00');
      await dialog.locator('.archive-event-newer').click();
      await dialog.getByText('המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.').waitFor();
      assert.equal(await dialog.locator('.archive-list button[aria-pressed="true"] time').textContent(), '05:16:00');
      await dialog.locator('.archive-event-newer').click();
      await dialog.getByText('המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.').waitFor();
      assert.equal(await dialog.locator('.archive-list button[aria-pressed="true"] time').textContent(), '05:12:00');
    }
    const lastLiveFrame = liveVideo && (await liveVideo.evaluate(el => el.getVideoPlaybackQuality().totalVideoFrames));
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), false);
    if (archiveCamera) {
      await page.waitForFunction(
        ({ id, liveVideo, lastLiveFrame }) => {
          const video = document.querySelector('.camera-card[data-id="' + id + '"] video');
          return video?.getVideoPlaybackQuality().totalVideoFrames > (video === liveVideo ? lastLiveFrame + 5 : 5);
        },
        { id: archive.id, liveVideo, lastLiveFrame },
        { timeout: 28000 },
      );
      const recordings = await context.newPage();
      try {
        const connected = recordings
          .waitForEvent('websocket', socket => {
            const url = new URL(socket.url());
            return url.searchParams.get('id') === archive.id && url.searchParams.get('mode') === 'archive';
          })
          .then(socket => socket.waitForEvent('framereceived'));
        await recordings.goto(origin + '/cameras/recordings/?camera=' + archive.id);
        assert.deepEqual(JSON.parse((await connected).payload), { type: 'ready' });
        assert.equal(await tile(archive.id).locator('.status-text').textContent(), 'מושהה לצפייה בהקלטות');
      } finally {
        await recordings.close();
      }
      await page.bringToFront();
      await page.waitForFunction(
        id => document.querySelector('.camera-card[data-id="' + id + '"]')?.dataset.state === 'live',
        archive.id,
        { timeout: 16000 },
      );
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(archiveConflicts, []);
    await page.locator('#leave-focus').click();
    await tile(motor.id)
      .locator('.tile-screen')
      .dblclick({ position: { x: 35, y: 65 } });
    await page.waitForFunction(() => document.fullscreenElement !== null);
    assert.equal(await tile(motor.id).locator('.ptz-controls').isVisible(), false);
    assert.equal(await tile(motor.id).getAttribute('data-engine'), 'go2rtc');
    await tile(motor.id)
      .locator('.tile-screen')
      .dblclick({ position: { x: 35, y: 65 } });
    await page.waitForFunction(() => document.fullscreenElement === null);
    assert.equal(await tile(motor.id).locator('.ptz-controls').isVisible(), false);
    console.log(archiveCamera ? 'Archive loaded and decoded from the actual camera' : 'Camera device controls passed');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

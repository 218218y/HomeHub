const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { existsSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38737);
const go2rtc = 'http://127.0.0.1:' + (process.env.CAMERA_GO2RTC_PORT || 38736);
const home = 'http://127.0.0.1:' + (process.env.HOMEHUB_PORT || 38732);
const browserPath =
  process.env.BROWSER_PATH ||
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(file => existsSync(file));

async function waitFor(check, timeout = 9000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 180));
  }
  assert.fail('Timed out waiting for go2rtc consumer state');
}

async function consumerCounts(names) {
  const response = await fetch(go2rtc + '/api/streams');
  const streams = await response.json();
  return names.map(name => streams[name]?.consumers?.length || 0);
}

(async () => {
  const catalogResponse = await fetch(origin + '/api/cameras');
  assert.equal(catalogResponse.ok, true);
  const { cameras } = await catalogResponse.json();
  const capabilities = async () => (await (await fetch(origin + '/api/device-capabilities')).json()).devices;
  const baselineCapabilities = await capabilities();
  assert.ok(cameras.length > 1);
  assert.ok(
    cameras.every(
      camera =>
        /^[0-9a-f]{24}$/.test(camera.id) &&
        /^(?:device-)?[0-9a-f]{24}$/.test(camera.layoutId) &&
        Object.keys(camera).every(key =>
          ['id', 'name', 'layoutId', 'alias', 'room', 'go2rtcAvailable', 'features'].includes(key),
        ),
    ),
  );
  assert.equal((await fetch(origin + '/api/streams')).status, 404);
  assert.equal((await fetch(origin + '/api/cameras', { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(origin + '/api/cameras', { method: 'POST' })).status, 405);
  if (process.env.CAMERA_CHECK_DREAME !== '0') {
    assert.equal((await fetch('http://127.0.0.1:38731/', { redirect: 'manual' })).ok, true);
  }

  const names = cameras.map(camera => camera.name);
  const baseline = await consumerCounts(names);
  const backToBaseline = async () => JSON.stringify(await consumerCounts(names)) === JSON.stringify(baseline);
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    let pageErrors = 0;
    let streamConnections = 0;
    page.on('pageerror', () => {
      pageErrors++;
    });
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname === '/stream') streamConnections++;
    });
    await page.goto(home + '/');
    await page.getByRole('heading', { name: 'מצלמות', exact: true }).waitFor();
    assert.equal(await page.locator('.home-title, .sitebar').count(), 0);
    assert.ok((await page.locator('.app-camera').boundingBox()).y < 40);
    assert.equal(await page.locator('.app-vacuum').getAttribute('href'), '/apps/dreame');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    await page.getByRole('button', { name: 'מעבר למצב כהה' }).click();
    await page.reload();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    if (process.env.CAMERA_CAPTURE_LAYOUT) {
      await page.waitForFunction(() => document.querySelector('.app-camera .home-status').textContent.length > 0);
      await page.screenshot({ path: path.join(os.tmpdir(), 'camera-hub-home.png') });
    }
    await page.locator('.app-camera').click();
    await page.waitForFunction(count => document.querySelectorAll('.camera-card').length === count, cameras.length);
    assert.equal(await page.locator('h1, #camera-summary, .back-link').count(), 0);
    const toolbar = page.locator('.sitebar .toolbar');
    assert.equal(await toolbar.locator('button:visible, select:visible').count(), 5);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    await toolbar.getByRole('button', { name: 'מעבר למצב כהה' }).click();
    assert.ok((await page.locator('.camera-card').first().boundingBox()).y < 135);
    assert.ok((await toolbar.boundingBox()).x < (await page.getByRole('link', { name: 'דף הבית' }).boundingBox()).x);
    if (process.env.CAMERA_CAPTURE_LAYOUT) {
      await page.screenshot({ path: path.join(os.tmpdir(), 'camera-hub-grid.png') });
    }
    assert.equal(await page.locator('.camera-grid video').count(), 0);
    await page.locator('.view-settings > summary').click();
    assert.equal(await page.locator('#live-engine').inputValue(), 'xiaomi');
    await page.locator('#live-engine').selectOption('go2rtc');
    await page.locator('.view-settings > summary').click();
    await waitFor(backToBaseline);

    const tile = index => page.locator('.camera-card[data-id="' + cameras[index].id + '"]');
    const action = (index, name) => tile(index).locator('[data-action="' + name + '"]');
    const clickControl = async (index, name) => {
      await tile(index).locator('.tile-screen').hover();
      await action(index, name).click();
    };
    const waitVideo = index =>
      page.waitForFunction(
        id => {
          const video = document.querySelector('.camera-card[data-id="' + id + '"] video');
          return video?.videoWidth > 0 && video.currentTime > 0.12;
        },
        cameras[index].id,
        { timeout: 26000 },
      );
    const started = [];
    const failed = [];
    const testCameras = process.env.CAMERA_ALL ? cameras.length : 2;
    for (let index = 0; index < testCameras; index++) {
      await action(index, 'play').click();
      try {
        await waitVideo(index);
        await waitFor(async () => (await consumerCounts(names))[index] === baseline[index] + 1);
        started.push(index + 1);
      } catch {
        failed.push(index + 1);
      }
      await page
        .locator('#stop-all')
        .click({ timeout: 500 })
        .catch(() => {});
      await waitFor(backToBaseline);
    }
    console.log('Actual video and individual playback release:', started.length + '/' + testCameras);
    if (failed.length) console.log('Catalog positions without a confirmed video frame:', failed.join(', '));
    assert.deepEqual(failed, []);

    if (process.env.CAMERA_ALL) {
      await page.setViewportSize({ width: 1560, height: 1550 });
      const began = Date.now();
      await page.locator('#start-all').click();
      await Promise.all(cameras.map((_, index) => waitVideo(index)));
      console.log('All channels playing together after', Date.now() - began, 'ms');
      await page.locator('#stop-all').click();
      await waitFor(backToBaseline);
      await page.setViewportSize({ width: 1366, height: 900 });
    }

    const motor = cameras.findIndex(camera =>
      baselineCapabilities.some(device => device.id === camera.id && device.move),
    );
    if (motor >= 0) {
      await action(motor, 'play').click();
      await waitVideo(motor);
      const player = await tile(motor).locator('.video-layer video').elementHandle();
      const before = streamConnections;
      const cycles = Math.max(1, Number(process.env.CAMERA_FOCUS_CYCLES || 0));
      for (let i = 0; i < cycles; i++) {
        await clickControl(motor, 'fullscreen');
        await page.waitForFunction(() => document.fullscreenElement !== null);
        assert.equal(await tile(motor).locator('.ptz-controls').isVisible(), false);
        assert.equal(
          await tile(motor)
            .locator('.video-layer video')
            .evaluate((video, original) => video === original, player),
          true,
        );
        await clickControl(motor, 'fullscreen');
        await page.waitForFunction(() => document.fullscreenElement === null);
        assert.equal(
          await tile(motor)
            .locator('.video-layer video')
            .evaluate((video, original) => video === original, player),
          true,
        );
      }
      assert.equal(streamConnections, before);
      await page.locator('#stop-all').click();
      await waitFor(backToBaseline);
    }

    await page.evaluate(() => window.scrollTo(0, 0));
    await action(0, 'play').click();
    await action(1, 'play').click();
    await Promise.all([waitVideo(0), waitVideo(1)]);

    const bothAreConnected = async () => {
      const counts = await consumerCounts(names);
      return counts[0] === baseline[0] + 1 && counts[1] === baseline[1] + 1;
    };
    await waitFor(bothAreConnected);
    assert.deepEqual(await capabilities(), baselineCapabilities);
    const connectionsBeforeSwitching = streamConnections;
    await page.locator('#columns').selectOption('1');
    await tile(cameras.length - 1).evaluate(card => card.scrollIntoView({ block: 'end' }));
    assert.ok(await tile(0).evaluate(card => card.getBoundingClientRect().bottom <= 0));
    await page.evaluate(() => {
      // Playwright emulates focus in Chromium, even when another tab is selected.
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await new Promise(resolve => setTimeout(resolve, 5500));
    assert.equal(await bothAreConnected(), true);
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#columns').selectOption('auto');
    await Promise.all(
      [0, 1].map(async index => {
        const previousTime = await tile(index)
          .locator('.video-layer video')
          .evaluate(video => video.currentTime);
        await page.waitForFunction(
          ({ id, previousTime }) => {
            const video = document.querySelector('.camera-card[data-id="' + id + '"] video');
            return video?.currentTime > previousTime + 0.1;
          },
          { id: cameras[index].id, previousTime },
          { timeout: 2500 },
        );
      }),
    );
    assert.equal(streamConnections, connectionsBeforeSwitching);

    await tile(0).locator('.tile-screen').hover();
    await action(0, 'play').click();
    await waitFor(async () => {
      const counts = await consumerCounts(names);
      return counts[0] === baseline[0] && counts[1] === baseline[1] + 1;
    });
    await clickControl(0, 'focus');
    await waitVideo(0);
    const first = baselineCapabilities.find(device => device.id === cameras[0].id);
    const second = baselineCapabilities.find(device => device.id === cameras[1].id);
    const sibling = first?.direct && first.group && first.group === second?.group;
    await waitFor(async () => (await consumerCounts(names))[1] === baseline[1] + (sibling ? 0 : 1));
    await page.locator('#leave-focus').click();
    await waitVideo(1);
    assert.equal(await tile(0).locator('.video-layer video').count(), 0);
    await action(0, 'play').click();
    await waitVideo(0);
    await waitFor(bothAreConnected);
    // Enable in case this browser denied automatic audio before user interaction.
    for (const i of [0, 1]) {
      const video = tile(i).locator('.video-layer video');
      if (await video.evaluate(node => node.muted)) await clickControl(i, 'sound');
      assert.equal(await video.evaluate(node => node.muted), false);
    }
    await clickControl(0, 'sound');
    assert.equal(
      await tile(0)
        .locator('.video-layer video')
        .evaluate(video => video.muted),
      true,
    );
    assert.equal(
      await tile(1)
        .locator('.video-layer video')
        .evaluate(video => video.muted),
      false,
    );
    await clickControl(0, 'sound');
    const connectionsBeforeFullscreen = streamConnections;
    const screen = tile(0).locator('.tile-screen');
    await screen.dblclick({ position: { x: 35, y: 65 } });
    await page.waitForFunction(id => document.fullscreenElement?.dataset.id === id, cameras[0].id);
    assert.match(await action(0, 'fullscreen').getAttribute('aria-label'), /צא ממסך מלא/);
    await screen.dblclick({ position: { x: 35, y: 65 } });
    await page.waitForFunction(() => document.fullscreenElement === null);
    await waitVideo(1);
    await waitFor(bothAreConnected);
    assert.equal(streamConnections, connectionsBeforeFullscreen);
    await page.locator('#stop-all').click();
    await waitFor(backToBaseline);

    await clickControl(0, 'size');
    await page.locator('#columns').selectOption('2');
    await page.locator('.view-settings > summary').click();
    await page.locator('#reorder').click();
    await action(0, 'next').click();
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[1].id);
    await screen.scrollIntoViewIfNeeded();
    const from = await screen.boundingBox();
    const to = await tile(1).locator('.tile-screen').boundingBox();
    await page.mouse.move(from.x + from.width * 0.35, from.y + from.height * 0.35);
    await page.mouse.down();
    await page.locator('.camera-drag-preview').waitFor();
    await page.mouse.move(to.x + to.width * 0.35, to.y + to.height * 0.35);
    await page.waitForFunction(
      id => document.querySelector('.camera-card.reorder-target')?.dataset.id === id,
      cameras[1].id,
    );
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[1].id);
    await page.mouse.up();
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[0].id);
    await action(0, 'next').click();
    await page.reload();
    await tile(0).waitFor();
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[1].id);
    assert.equal(await tile(0).getAttribute('data-size'), 'large');
    assert.equal(await page.locator('#columns').inputValue(), '2');
    await page.locator('.view-settings > summary').click();
    await page.locator('#reset-layout').click();
    await page.locator('.view-settings > summary').click();
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[0].id);
    assert.equal(await page.locator('#columns').inputValue(), 'auto');

    await page.setViewportSize({ width: 375, height: 780 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true);
    assert.ok((await page.locator('.camera-card').first().boundingBox()).y < 135);
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.locator('#start-all').click();
    await waitVideo(1);
    await page.goto(origin + '/');
    await waitFor(backToBaseline);

    let attempts = 0;
    let firstConnection;
    await page.routeWebSocket(
      url => url.pathname === '/stream',
      socket => {
        socket.connectToServer();
        if (++attempts === 1) firstConnection = socket;
      },
    );
    await page.goto(origin + '/cameras/');
    await action(1, 'play').click();
    await waitVideo(1);
    await firstConnection.close({ code: 1011 });
    await waitFor(() => attempts === 2);
    await waitVideo(1);
    await page.locator('#stop-all').click();
    await waitFor(backToBaseline);
    assert.equal(attempts, 2);

    const diagnostic = await context.newPage();
    let profileChecks = 0;
    let addressLookups = 0;
    await diagnostic.route('**/live-network', route => {
      profileChecks++;
      return route.fulfill({ json: { issue: 'publicCameraNetwork' } });
    });
    await diagnostic.route('**/locate', route => {
      addressLookups++;
      return route.fulfill({ json: { changed: false } });
    });
    await diagnostic.routeWebSocket(
      url => url.pathname === '/stream',
      socket => {
        socket.onMessage(() =>
          socket.send(JSON.stringify({ type: 'error', value: 'streams: read udp [::]:54000: i/o timeout' })),
        );
      },
    );
    await diagnostic.goto(origin + '/cameras/');
    await diagnostic.locator('.camera-card').first().locator('[data-action="play"]').click();
    await diagnostic.getByText('Windows מסווג את רשת המצלמה כציבורית.', { exact: false }).waitFor({ timeout: 14000 });
    assert.equal(profileChecks, 1);
    assert.equal(addressLookups, 0);
    await diagnostic.close();

    assert.equal(pageErrors, 0);
    if (failed.length) process.exitCode = 1;
    console.log(
      'Scrolling, hidden-page events, fullscreen, audio controls, layout persistence, transport recovery and teardown passed.',
    );
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

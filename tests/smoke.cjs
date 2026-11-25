const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { existsSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || '../../dreame/node_modules/playwright');

const origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38732);
const go2rtc = 'http://127.0.0.1:1984';
const browserPath = process.env.BROWSER_PATH || [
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
  assert.ok(cameras.length > 1);
  assert.ok(cameras.every(camera => /^[0-9a-f]{24}$/.test(camera.id) && Object.keys(camera).length === 2));
  assert.equal((await fetch(origin + '/api/streams')).status, 404);
  assert.equal((await fetch(origin + '/api/cameras', { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(origin + '/api/cameras', { method: 'POST' })).status, 405);
  assert.equal((await fetch('http://127.0.0.1:38731/', { redirect: 'manual' })).ok, true);

  const names = cameras.map(camera => camera.name);
  const baseline = await consumerCounts(names);
  const backToBaseline = async () => JSON.stringify(await consumerCounts(names)) === JSON.stringify(baseline);
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    let pageErrors = 0;
    page.on('pageerror', () => { pageErrors++; });
    await page.goto(origin + '/');
    await page.getByRole('heading', { name: /מרכז הבית/ }).waitFor();
    assert.equal(await page.locator('.app-vacuum').getAttribute('href'), 'http://127.0.0.1:38731/');
    if (process.env.CAMERA_CAPTURE_LAYOUT) {
      await page.waitForFunction(() => document.querySelector('#camera-count').textContent.includes('וידאו'));
      await page.screenshot({ path: path.join(os.tmpdir(), 'camera-hub-home.png') });
    }
    await page.locator('.app-camera').click();
    await page.waitForFunction(count => document.querySelectorAll('.camera-card').length === count, cameras.length);
    if (process.env.CAMERA_CAPTURE_LAYOUT) {
      await page.screenshot({ path: path.join(os.tmpdir(), 'camera-hub-grid.png') });
    }
    assert.equal(await page.locator('video').count(), 0);
    await waitFor(backToBaseline);

    const tile = index => page.locator('.camera-card[data-id="' + cameras[index].id + '"]');
    const action = (index, name) => tile(index).locator('[data-action="' + name + '"]');
    const waitVideo = index => page.waitForFunction(id => {
      const video = document.querySelector('.camera-card[data-id="' + id + '"] video');
      return video?.videoWidth > 0 && video.currentTime > 0.12;
    }, cameras[index].id, { timeout: 26000 });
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
      await page.locator('#stop-all').click({ timeout: 500 }).catch(() => {});
      await waitFor(backToBaseline);
    }
    console.log('Actual video and individual playback release:', started.length + '/' + testCameras);
    if (failed.length) console.log('Catalog positions without a confirmed video frame:', failed.join(', '));

    await page.evaluate(() => window.scrollTo(0, 0));
    await action(0, 'play').click();
    await action(1, 'play').click();
    await Promise.all([waitVideo(0), waitVideo(1)]);
    await action(0, 'play').click();
    await waitFor(async () => {
      const counts = await consumerCounts(names);
      return counts[0] === baseline[0] && counts[1] === baseline[1] + 1;
    });
    await action(0, 'focus').click();
    await waitVideo(0);
    await waitFor(async () => {
      const counts = await consumerCounts(names);
      return counts[0] === baseline[0] + 1 && counts[1] === baseline[1];
    });
    await page.locator('#leave-focus').click();
    await waitVideo(1);
    await action(0, 'sound').click();
    assert.equal(await tile(0).locator('video').evaluate(video => video.muted), false);
    await action(1, 'sound').click();
    assert.equal(await tile(0).locator('video').evaluate(video => video.muted), true);
    assert.equal(await tile(1).locator('video').evaluate(video => video.muted), false);
    await action(0, 'fullscreen').click();
    await page.waitForFunction(id => document.fullscreenElement?.dataset.id === id, cameras[0].id);
    await waitFor(async () => {
      const counts = await consumerCounts(names);
      return counts[0] === baseline[0] + 1 && counts[1] === baseline[1];
    });
    await action(0, 'fullscreen').click();
    await waitVideo(1);
    await page.locator('#stop-all').click();
    await waitFor(backToBaseline);

    await action(0, 'size').click();
    await page.locator('#columns').selectOption('2');
    await page.locator('#reorder').click();
    await action(0, 'next').click();
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[1].id);
    await tile(0).locator('.reorder-grip').dragTo(tile(1));
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[0].id);
    await action(0, 'next').click();
    await page.reload();
    await tile(0).waitFor();
    assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), cameras[1].id);
    assert.equal(await tile(0).getAttribute('data-size'), 'large');
    assert.equal(await page.locator('#columns').inputValue(), '2');

    await page.setViewportSize({ width: 375, height: 780 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true);
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.locator('#start-all').click();
    await waitVideo(1);
    await page.goto(origin + '/');
    await waitFor(backToBaseline);
    assert.equal(pageErrors, 0);
    if (failed.length) process.exitCode = 1;
    console.log('Navigation, isolated stop, focus, fullscreen, audio controls, layout persistence, mobile width and teardown passed.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const origin = 'http://127.0.0.1:' + (process.env.CAMERA_HUB_PORT || 38737);
const executable = process.env.BROWSER_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const dwell = Number(process.env.CAMERA_BACKGROUND_MS || 25000);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function browserPort(profile) {
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 50; i++) {
    if (existsSync(portFile)) return (await fs.readFile(portFile, 'utf8')).split(/\r?\n/)[0];
    await sleep(150);
  }
  assert.fail('Chrome did not open a debugging port');
}

async function sample(page, ids) {
  return page.evaluate(
    ids =>
      ids.map(id => {
        const tile = document.querySelector('.camera-card[data-id="' + id + '"]');
        const video = tile.querySelector('video');
        return {
          frames: video.getVideoPlaybackQuality().totalVideoFrames,
          time: video.currentTime,
          rate: video.playbackRate,
          state: tile.dataset.state,
        };
      }),
    ids,
  );
}

async function assertContinuous(page, ids) {
  await sleep(1000);
  let before = await sample(page, ids);
  for (let interval = 0; interval < 2; interval++) {
    await sleep(1000);
    const now = await sample(page, ids);
    assert.ok(
      now.every(frame => frame.rate === 1),
      JSON.stringify(now),
    );
    assert.ok(
      now.every((frame, i) => frame.frames - before[i].frames > 5),
      'Only a still frame appeared after returning: ' + JSON.stringify(now),
    );
    before = now;
  }
}

(async () => {
  const temp = await fs.realpath(os.tmpdir());
  const profile = await fs.mkdtemp(path.join(temp, 'camera-background-test-'));
  const chrome = spawn(
    executable,
    ['--headless', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
    { windowsHide: true, stdio: 'ignore' },
  );
  let browser, session;
  try {
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + (await browserPort(profile)), { noDefaults: true });
    const context = browser.contexts()[0];
    const page = context.pages()[0];
    session = await context.newCDPSession(page);
    const { cameras } = await (await fetch(origin + '/api/cameras')).json();
    const streams = await (await fetch('http://127.0.0.1:38736/api/streams')).json();
    const ids = cameras
      .filter(camera => !streams[camera.name]?.consumers?.length)
      .slice(0, 3)
      .map(camera => camera.id);
    assert.ok(ids.length, 'No idle camera available for a background playback check');
    let connections = 0;
    let closed = 0;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/stream') return;
      connections++;
      socket.on('close', () => closed++);
    });
    await page.goto(origin + '/cameras/');
    await page.locator('#columns').selectOption('4');
    for (const id of ids) {
      await page.locator('.camera-card[data-id="' + id + '"] [data-action="play"]').click();
    }
    await page.waitForFunction(
      ids =>
        ids.every(id => {
          const video = document.querySelector('.camera-card[data-id="' + id + '"] video');
          return video?.getVideoPlaybackQuality().totalVideoFrames > 5;
        }),
      ids,
      { timeout: 26000 },
    );

    const newTab = context.waitForEvent('page');
    await page.evaluate(() => {
      window.open('about:blank', '_blank');
    });
    const other = await newTab;
    await other.bringToFront();
    await page.waitForFunction(() => document.hidden, null, { polling: 200 });
    await sleep(dwell);
    await page.bringToFront();
    await page.waitForFunction(() => !document.hidden, null, { polling: 200 });
    await assertContinuous(page, ids);
    assert.deepEqual([connections, closed], [ids.length, 0]);

    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await page.waitForFunction(() => document.hidden, null, { polling: 200 });
    await sleep(dwell);
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await page.waitForFunction(() => !document.hidden, null, { polling: 200 });
    await assertContinuous(page, ids);
    assert.deepEqual([connections, closed], [ids.length, 0]);
    assert.deepEqual(errors, []);
    await other.close();
    await page.goto(origin + '/');
    console.log(
      ids.length +
        ' cameras showed continuous frames after backgrounding and minimizing; original connections remained open.',
    );
  } finally {
    await session?.send('Browser.close').catch(() => {});
    await browser?.close().catch(() => {});
    if (chrome.exitCode === null) {
      await sleep(400);
      if (chrome.exitCode === null) chrome.kill();
    }
    const resolved = await fs.realpath(profile);
    if (path.dirname(resolved) === temp && path.basename(resolved).startsWith('camera-background-test-')) {
      await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
    }
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

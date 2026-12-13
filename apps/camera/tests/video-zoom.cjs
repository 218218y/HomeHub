const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Use the production gesture module and styles in a small real Chromium page.
// This isolates input and painting from network, video decoding and cameras.
async function exerciseVideoZoom(browser) {
  const page = await browser.newPage({ viewport: { width: 400, height: 700 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  try {
    const read = path => readFileSync(join(__dirname, path), 'utf8');
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${read('../../../shared/ui/base.css')}</style><style>${read('../public/style.css')}
      body { margin: 0; min-height: 1800px; } #live { width: 100%; height: 280px; } #archive { width: 100%; height: 100%; }
      </style></head><body><div class="camera-card"><div id="live" class="tile-screen"><div id="picture" class="video-layer"></div>
      <div id="archive" class="archive-screen"><video id="recording"></video></div></div></div>
      <script type="module">${read('../public/video-zoom.js')}
      const lifetime = new AbortController();
      window.liveZoom = attachZoom(live, picture, () => true, lifetime.signal);
      window.archiveZoom = attachZoom(archive, recording, () => true, lifetime.signal);
      window.disposeZoom = () => lifetime.abort();
      window.zoomLoaded = true;</script></body></html>`);
    await page.waitForFunction(() => window.zoomLoaded);
    const wheel = (selector, ctrlKey = false) => page.locator(selector).evaluate((node, ctrlKey) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -160, ctrlKey, clientX: 200, clientY: 140 });
      node.dispatchEvent(event);
      return event.defaultPrevented;
    }, ctrlKey);
    for (const selector of ['#live', '#archive']) {
      assert.equal(await page.locator(selector).evaluate(node => getComputedStyle(node).touchAction), 'auto');
      assert.equal(await wheel(selector), false);
      assert.equal(await wheel(selector, true), false);
    }
    await page.mouse.move(200, 140);
    await page.mouse.wheel(0, 150);
    await page.waitForFunction(() => scrollY > 0);
    await page.evaluate(() => scrollTo(0, 0));
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, points = []) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await page.waitForFunction(() => visualViewport.scale > 1.5);
    await touch('touchStart', [[170, 170]]);
    for (let i = 1; i <= 8; i++) await touch('touchMove', [[170 - i * 9, 170]]);
    await touch('touchEnd');
    await page.waitForFunction(() => visualViewport.offsetLeft > 10);
    await touch('touchStart', [[150, 170]]);
    for (let i = 1; i <= 8; i++) await touch('touchMove', [[150, 170 - i * 10]]);
    await touch('touchEnd');
    await page.waitForFunction(() => visualViewport.offsetTop > 10 || scrollY > 10);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await page.evaluate(() => {
      scrollTo(0, 0);
      window.liveZoom.setMode('fullscreen');
      window.archiveZoom.setMode('fullscreen');
    });
    assert.equal(await page.locator('#archive').evaluate(node => getComputedStyle(node).touchAction), 'none');
    assert.equal(await wheel('#archive', true), true);
    await page.waitForFunction(() => recording.style.transform.includes('scale('));
    assert.equal(await page.locator('#picture').evaluate(node => node.style.transform), '');
    const burst = await page.evaluate(() => {
      let reads = 0;
      const original = archive.getBoundingClientRect;
      archive.getBoundingClientRect = function () { reads++; return original.call(this); };
      const before = recording.style.transform;
      try {
        for (let i = 0; i < 40; i++) archive.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, deltaY: -160, clientX: 200, clientY: 140,
        }));
        return { reads, unchanged: before === recording.style.transform };
      } finally { archive.getBoundingClientRect = original; }
    });
    assert.ok(burst.reads <= 1 && burst.unchanged, 'one geometry read and no synchronous repaint for an input burst');
    await page.waitForFunction(() => recording.style.transform.includes('scale(10)'));
    const previous = await page.locator('#recording').evaluate(node => node.style.transform);
    await page.mouse.move(190, 140);
    await page.mouse.down();
    await page.mouse.move(230, 160, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction(before => recording.style.transform !== before, previous);
    await page.evaluate(() => { window.archiveZoom.setMode('page'); window.liveZoom.setMode('page'); });
    assert.equal(await page.locator('#recording').evaluate(node => node.style.transform), '');
    assert.equal(await page.locator('#archive').evaluate(node => getComputedStyle(node).touchAction), 'auto');
    await page.evaluate(() => { window.archiveZoom.setMode('fullscreen'); window.liveZoom.setMode('fullscreen'); });
    await touch('touchStart', [[130, 120], [230, 120]]);
    for (let i = 1; i <= 7; i++) await touch('touchMove', [[130 - i * 5, 120], [230 + i * 5, 120]]);
    await touch('touchEnd');
    await page.waitForFunction(() => recording.style.transform.includes('scale('));
    assert.equal(await page.evaluate(() => visualViewport.scale), 1);
    await page.evaluate(() => window.disposeZoom());
    assert.equal(await page.locator('.zoom-reset').count(), 0);
    assert.equal(await page.locator('#recording').evaluate(node => node.style.transform), '');
  } finally { await page.close(); }
}

module.exports = { exerciseVideoZoom };

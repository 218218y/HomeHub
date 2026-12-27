const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');

// Use the production gesture module and styles in a small real Chromium page.
// This isolates input and painting from network, video decoding and cameras.
async function exerciseVideoZoom(browser) {
  const page = await browser.newPage({
    viewport: { width: 400, height: 700 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 1,
  });
  try {
    const read = path => readFileSync(join(__dirname, path), 'utf8');
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${read('../../../shared/ui/presentation.css')}</style><style>${read('../../../shared/ui/base.css')}</style><style>${read('../../../shared/ui/camera-archive.css')}
${read('../public/style.css')}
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
    const wheel = (selector, ctrlKey = false) =>
      page.locator(selector).evaluate((node, ctrlKey) => {
        const event = new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaY: -160,
          ctrlKey,
          clientX: 200,
          clientY: 140,
        });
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
    const touch = (type, points = []) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: points.map(([x, y], id) => ({ x, y, id })),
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
    await page.waitForFunction(() => visualViewport.scale === 1);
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
      archive.getBoundingClientRect = function () {
        reads++;
        return original.call(this);
      };
      const before = recording.style.transform;
      try {
        for (let i = 0; i < 40; i++)
          archive.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              deltaY: -160,
              clientX: 200,
              clientY: 140,
            }),
          );
        return { reads, unchanged: before === recording.style.transform };
      } finally {
        archive.getBoundingClientRect = original;
      }
    });
    assert.ok(burst.reads <= 1 && burst.unchanged, 'one geometry read and no synchronous repaint for an input burst');
    await page.waitForFunction(() => recording.style.transform.includes('scale(10)'));
    const previous = await page.locator('#recording').evaluate(node => node.style.transform);
    const surface = page.locator('#archive');
    await surface.hover();
    const drag = await surface.boundingBox();
    assert.ok(drag, 'the archive surface has a layout box');
    const x = drag.x + drag.width / 2;
    const y = drag.y + drag.height / 2;
    assert.equal(
      await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-video-zoom-surface]')?.id, {
        x,
        y,
      }),
      'archive',
    );
    await page.mouse.down();
    await page.mouse.move(x + 40, y + 20, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction(before => recording.style.transform !== before, previous);
    await page.evaluate(() => {
      window.archiveZoom.setMode('page');
      window.liveZoom.setMode('page');
    });
    assert.equal(await page.locator('#recording').evaluate(node => node.style.transform), '');
    assert.equal(await page.locator('#archive').evaluate(node => getComputedStyle(node).touchAction), 'auto');
    await page.evaluate(async () => {
      window.archiveZoom.setMode('fullscreen');
      window.liveZoom.setMode('fullscreen');
      scrollTo(0, 0);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.waitForFunction(() => visualViewport.scale === 1);
    const touchBox = await page.locator('#archive').boundingBox();
    assert.ok(touchBox && touchBox.y >= -100 && touchBox.y + touchBox.height > 120);
    const touchY = Math.max(50, Math.min(220, touchBox.y + touchBox.height / 2));
    await touch('touchStart', [
      [130, touchY],
      [230, touchY],
    ]);
    for (let i = 1; i <= 7; i++)
      await touch('touchMove', [
        [130 - i * 5, touchY],
        [230 + i * 5, touchY],
      ]);
    await touch('touchEnd');
    await page.waitForFunction(() => recording.style.transform.includes('scale('));
    assert.equal(await page.evaluate(() => visualViewport.scale), 1);
    await page.evaluate(() => window.disposeZoom());
    assert.equal(await page.locator('.zoom-reset').count(), 0);
    assert.equal(await page.locator('#recording').evaluate(node => node.style.transform), '');
  } finally {
    await page.close();
  }
  await exerciseStableZoom(browser);
  await exercisePlayingZoom(browser);
}

// A fullscreen picture must not drift when its viewport changes or when
// the browser tries to scroll its transformed overflow. Test both renderers
// in RTL, with the real styles and a non-central 10x focal point.
async function exerciseStableZoom(browser) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 1100 } });
  try {
    const read = path => readFileSync(join(__dirname, path), 'utf8');
    await page.setContent(`<!doctype html><html dir="rtl"><head>
      <style>${read('../../../shared/ui/presentation.css')}</style><style>${read('../../../shared/ui/base.css')}</style><style>${read('../../../shared/ui/camera-archive.css')}
${read('../public/style.css')}
      body { margin: 0; } .test-surface { width: 800px; height: 450px; border: 0; }
      </style></head><body><div id="live" class="tile-screen test-surface"><div id="picture" class="video-layer"></div></div>
      <div id="archive" class="archive-screen test-surface"><video id="recording"></video></div>
      <script type="module">${read('../public/video-zoom.js')}
      const lifetime = new AbortController();
      ${read('../public/playback-controls.js')}
      bindPlaybackActivity(live, { signal: lifetime.signal });
      bindPlaybackActivity(archive, { signal: lifetime.signal });
      window.mediaReady = true;
      window.zoomers = [attachZoom(live, picture, () => mediaReady, lifetime.signal),
        attachZoom(archive, recording, () => mediaReady, lifetime.signal)];
      for (const zoom of zoomers) zoom.setMode('fullscreen');
      window.zoomLoaded = true;</script></body></html>`);
    await page.waitForFunction(() => window.zoomLoaded);
    for (const [index, selector, pictureSelector] of [
      [0, '#live', '#picture'],
      [1, '#archive', '#recording'],
    ]) {
      const surface = page.locator(selector),
        picture = page.locator(pictureSelector);
      await surface.evaluate(node => {
        const box = node.getBoundingClientRect();
        for (let i = 0; i < 8; i++)
          node.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              ctrlKey: true,
              deltaY: -160,
              clientX: box.left + box.width * 0.65,
              clientY: box.top + box.height * 0.6,
            }),
          );
      });
      await page.waitForFunction(
        selector => document.querySelector(selector).style.transform.includes('scale(10)'),
        pictureSelector,
      );
      const result = await surface.evaluate(async (node, selector) => {
        const image = document.querySelector(selector);
        const transform = image.style.transform;
        const settle = () =>
          new Promise(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          );
        const focalPoint = () => {
          const box = node.getBoundingClientRect(),
            media = image.getBoundingClientRect();
          return [
            (box.left + box.width / 2 - media.left) / media.width,
            (box.top + box.height / 2 - media.top) / media.height,
          ];
        };
        const before = focalPoint();
        let reads = 0,
          writes = 0;
        const original = node.getBoundingClientRect;
        const mutation = new MutationObserver(records => {
          writes += records.length;
        });
        mutation.observe(image, { attributes: true, attributeFilter: ['style'] });
        node.getBoundingClientRect = function () {
          reads++;
          return original.call(this);
        };
        try {
          // Native scrolling must be restored to zero even in RTL.
          node.scrollLeft = -300;
          node.scrollTop = 200;
          await settle();
          const scroll = [node.scrollLeft, node.scrollTop];
          // An idle viewport resize, including display:none, must not clamp
          // translations in pixels or cause any JS transform writes.
          node.style.width = '400px';
          node.style.height = '225px';
          await settle();
          const resized = focalPoint();
          reads--; // Explicit test measurement, not a production read.
          node.style.display = 'none';
          await settle();
          node.style.display = '';
          node.style.width = '';
          node.style.height = '';
          await settle();
          // A burst pushing against the zoom limit is a true no-op.
          for (let i = 0; i < 40; i++)
            node.dispatchEvent(
              new WheelEvent('wheel', {
                bubbles: true,
                cancelable: true,
                deltaY: -160,
                clientX: 200,
                clientY: 140,
              }),
            );
          await settle();
          return { before, resized, scroll, reads, writes, unchanged: transform === image.style.transform };
        } finally {
          mutation.disconnect();
          node.getBoundingClientRect = original;
        }
      }, pictureSelector);
      assert.deepEqual(result.scroll, [0, 0], 'the zoom surface restores its origin after browser scrolling');
      assert.ok(
        result.before.every((value, axis) => Math.abs(value - result.resized[axis]) < 1e-6),
        'relative focal point survives viewport resize',
      );
      assert.ok(result.unchanged, 'temporary zero size must not reset the transform');
      assert.equal(result.reads, 0, 'idle resize and capped zoom perform no geometry reads');
      assert.equal(result.writes, 0, 'idle resize and capped zoom perform no transform writes');
      const stableTransform = await picture.evaluate(node => node.style.transform);
      await page.waitForFunction(
        selector => !document.querySelector(selector).classList.contains('playback-active'),
        selector,
      );
      assert.equal(
        await picture.evaluate(node => node.style.transform),
        stableTransform,
        'control auto-hide does not move the picture',
      );

      // Drag while ready, lose readiness mid-gesture, then resume: only the
      // new five-pixel movement should be applied, not the buffered movement.
      const box = await surface.boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      const translation = () => picture.evaluate(node => new DOMMatrixReadOnly(getComputedStyle(node).transform).m41);
      await surface.evaluate(node => {
        const original = node.getBoundingClientRect;
        window.dragReads = 0;
        node.getBoundingClientRect = function () {
          window.dragReads++;
          return original.call(this);
        };
        window.restoreGeometry = () => {
          node.getBoundingClientRect = original;
        };
      });
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 20, y);
      await page.waitForTimeout(50);
      const prior = await translation();
      await page.evaluate(() => {
        window.mediaReady = false;
      });
      await page.mouse.move(x + 120, y, { steps: 4 });
      await page.evaluate(() => {
        window.mediaReady = true;
      });
      await page.mouse.move(x + 125, y);
      await page.mouse.up();
      await page.waitForTimeout(50);
      assert.ok(
        Math.abs((await translation()) - prior - 5) < 0.1,
        'reconnection must not replay stale pointer movement',
      );
      assert.equal(
        await page.evaluate(() => {
          window.restoreGeometry();
          return window.dragReads;
        }),
        0,
        'one-finger/mouse pan needs no viewport rect measurements',
      );
      await page.evaluate(index => window.zoomers[index].setMode('page'), index);
      assert.equal(await picture.evaluate(node => node.style.transform), '');
      assert.equal(await surface.evaluate(node => getComputedStyle(node).overflow), 'hidden');
    }
  } finally {
    await page.close();
  }
}

// Exercise the painted pixels of a continuously playing video, not just the
// transform of an empty layer. A strict CSP also checks CSSOM zoom updates, and
// refuses an inline style in the pages that the server sends.
async function exercisePlayingZoom(browser) {
  const read = path => readFileSync(join(__dirname, path), 'utf8').replace(/\r\n/g, '\n');
  for (const name of ['cameras.html', 'recordings.html']) assert.doesNotMatch(read('../.web/' + name), / style=/);
  const hash = source => `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
  const css =
    read('../../../shared/ui/presentation.css') +
    '\n' +
    read('../../../shared/ui/base.css') +
    '\n' +
    read('../../../shared/ui/camera-archive.css') +
    '\n' +
    read('../public/style.css') +
    '\nbody { margin: 0; } #surface { width: 100vw; height: 100vh; max-height: none; aspect-ratio: auto; border: 0; }';
  for (const archive of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const script = `
          ${read('../public/video-zoom.js')}
          ${read('../public/playback-controls.js')}
          const surface = document.getElementById('surface');
          const video = surface.querySelector('video');
          const picture = ${archive} ? video : surface.querySelector('.video-layer');
          window.violations = [];
          document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
          const canvas = document.createElement('canvas');
          canvas.width = 1280; canvas.height = 720;
          const ctx = canvas.getContext('2d');
          let tick = 0;
          function draw() {
            ctx.fillStyle = '#dc3020'; ctx.fillRect(0, 0, 1280, 720);
            ctx.fillStyle = '#20cc30'; ctx.fillRect(0, 0, 1280, 30 + tick++ % 60);
          }
          draw(); setInterval(draw, 50);
          video.srcObject = canvas.captureStream(20);
          window.zoomFrameCount = 0;
          function frame() { window.zoomFrameCount++; video.requestVideoFrameCallback(frame); }
          video.requestVideoFrameCallback(frame);
          await video.play();
          bindPlaybackActivity(surface);
          const zoom = attachZoom(surface, picture, () => video.readyState >= 2);
          zoom.setMode('fullscreen');
          window.fixtureReady = true;
        `;
      // Hashes authorize only the fixture's exact stylesheet and script, not
      // inline style attributes. Production continues to use external assets.
      await page.setContent(
        `<!doctype html><html dir="rtl"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hash(script)}; style-src 'self' ${hash(css)}; media-src 'self' blob:"><style>${css}</style></head><body><div class="camera-card viewer-fullscreen" data-state="live"><div id="surface" class="${archive ? 'archive-screen' : 'tile-screen'}">${archive ? '<video muted playsinline></video>' : '<div class="video-layer"><video muted playsinline></video></div>'}</div></div><div data-timeline-dates="buttons"></div><div data-timeline-view=""></div><script type="module">${script}</script></body></html>`,
      );
      await page.waitForFunction(() => window.fixtureReady && window.zoomFrameCount > 2, undefined, { timeout: 7000 });
      await page.evaluate(() => {
        const node = document.getElementById('surface');
        for (let i = 0; i < 8; i++)
          node.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              ctrlKey: true,
              deltaY: -160,
              clientX: 720,
              clientY: 380,
            }),
          );
      });
      const picture = page.locator(archive ? '#surface video' : '#surface .video-layer');
      await page.waitForFunction(
        archive =>
          document
            .querySelector(archive ? '#surface video' : '#surface .video-layer')
            .style.transform.includes('scale(10)'),
        archive,
      );
      const before = await picture.evaluate(node => node.style.transform);
      const firstFrames = await page.evaluate(() => window.zoomFrameCount);
      // Wait across control auto-hide and several watchdog-sized intervals.
      for (let sample = 0; sample < 5; sample++) {
        await page.waitForTimeout(1500);
        const screenshot = await page.screenshot({ clip: { x: 636, y: 356, width: 8, height: 8 } });
        const pixel = await page.evaluate(async bytes => {
          const bitmap = await createImageBitmap(
            new Blob([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], { type: 'image/png' }),
          );
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          return [...ctx.getImageData(4, 4, 1, 1).data];
        }, screenshot.toString('base64'));
        assert.ok(
          pixel[0] > 150 && pixel[1] < 100 && pixel[2] < 100,
          `painted video must stay visible at 10x: ${pixel}`,
        );
        assert.equal(await picture.evaluate(node => node.style.transform), before, 'idle playback must preserve zoom');
      }
      assert.ok(
        (await page.evaluate(() => window.zoomFrameCount)) > firstFrames + 10,
        'real video frames must continue to be presented',
      );
      assert.deepEqual(
        await page.evaluate(() => window.violations),
        [],
        'strict CSP must allow the zoom CSSOM updates',
      );
      assert.equal(
        await page.locator('[data-timeline-dates]').evaluate(node => getComputedStyle(node).display),
        'contents',
      );
      assert.equal(
        await page.locator('[data-timeline-view]').evaluate(node => getComputedStyle(node).display),
        'contents',
      );
      assert.equal(await picture.evaluate(node => getComputedStyle(node).willChange), 'auto');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
}

module.exports = { exerciseVideoZoom };

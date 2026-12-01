import assert from 'node:assert/strict';

// Real browser/video DOM and frame callbacks, but no physical camera or network
// decoder. The transport factory is the only replaced module export.
export async function exerciseCameraPlayback(page, mount, id, peerId) {
  await page.route(url => url.pathname === `${mount}/assets/mse-player.js` && !url.search, route => route.fulfill({
    contentType: 'text/javascript', body: `
      export { observeLiveFrames } from './mse-player.js?real=1';
      export function createMsePlayer(Source, layer, path, visible, failed, direct) {
        const video = document.createElement('video');
        video.muted = true; video.playsInline = true;
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 90;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const draw = () => { ctx.fillStyle = frame++ % 2 ? '#456' : '#789'; ctx.fillRect(0, 0, 160, 90); };
        draw();
        const stream = canvas.captureStream(20);
        const timer = setInterval(draw, 50);
        const sessions = window.fixtureSessions ??= [];
        const session = { path, direct, closed: false };
        sessions.push(session);
        video.srcObject = stream; layer.append(video); void video.play().catch(() => {});
        return { video, resume() { void video.play().catch(() => {}); }, ondisconnect() {
          if (session.closed) return;
          session.closed = true; clearInterval(timer); stream.getTracks().forEach(track => track.stop());
          video.pause(); video.srcObject = null; video.remove();
        } };
      }`,
  }));
  let moves = 0;
  await page.route(url => url.pathname === `${mount}/api/devices/${id}/step`, async route => {
    assert.equal(route.request().postDataJSON().direction, 'up');
    assert.ok(new URL(route.request().url()).searchParams.get('view'));
    moves++;
    await route.fulfill({ json: { sent: true } });
  });
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.reload();
  const card = key => page.locator(`.camera-card[data-id="${key}"]`);
  const tile = card(id), peer = card(peerId);
  const action = (item, name) => item.locator(`[data-action="${name}"]`);
  const live = (key, engine) => page.waitForFunction(({ key, engine }) => {
    const el = document.querySelector(`.camera-card[data-id="${key}"]`);
    return el?.dataset.state === 'live' && el.dataset.engine === engine;
  }, { key, engine });
  const same = (item, original) => item.locator('video').evaluate((video, prior) => video === prior, original);
  const choose = async engine => {
    await page.locator('.view-settings summary').click();
    await page.locator('#live-engine').selectOption(engine);
    await page.locator('.view-settings summary').click();
  };
  const count = () => page.evaluate(() => window.fixtureSessions.length);
  const screen = tile.locator('.tile-screen');
  const full = async expected => {
    await screen.dblclick({ position: { x: 85, y: 65 } });
    await page.waitForFunction(expected => Boolean(document.fullscreenElement) === expected, expected);
  };
  await page.locator('#columns').selectOption('3');
  await action(tile, 'play').click();
  await action(peer, 'play').click();
  await Promise.all([live(id, 'go2rtc'), live(peerId, 'go2rtc')]);
  const original = await tile.locator('video').elementHandle();
  const peerVideo = await peer.locator('video').elementHandle();
  assert.equal(await count(), 2);
  for (let i = 0; i < 3; i++) {
    await full(true);
    assert.equal(await tile.locator('.ptz-controls').isVisible(), false);
    assert.equal(await same(tile, original), true);
    if (!i) {
      await screen.hover({ position: { x: 130, y: 100 } });
      await page.waitForFunction(el => Number(getComputedStyle(el).opacity) > .9, await tile.locator('.playback').elementHandle());
      await page.waitForFunction(el => Number(getComputedStyle(el).opacity) < .05, await tile.locator('.playback').elementHandle(), { timeout: 5000 });
    }
    await full(false);
    assert.equal(await same(tile, original), true);
    assert.equal(await same(peer, peerVideo), true);
  }
  assert.equal(await count(), 2);
  await action(tile, 'focus').click();
  await live(id, 'xiaomi');
  assert.equal(await same(tile, original), false);
  await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === `${mount}/api/devices/${id}/step`),
    tile.locator('[data-direction="up"]').click()]);
  assert.equal(moves, 1);
  await page.locator('#leave-focus').click();
  await live(id, 'go2rtc');
  assert.equal(await same(peer, peerVideo), true);
  await choose('xiaomi');
  await live(id, 'xiaomi');
  assert.equal(await tile.locator('.ptz-controls').isVisible(), true);
  const smallWidth = (await tile.locator('[data-direction="up"]').boundingBox()).width;
  const xiaomi = await tile.locator('video').elementHandle();
  const before = await count();
  await full(true);
  assert.equal(await same(tile, xiaomi), true);
  assert.ok((await tile.locator('[data-direction="up"]').boundingBox()).width > smallWidth);
  await full(false);
  await action(tile, 'focus').click();
  assert.equal(await same(tile, xiaomi), true);
  await page.locator('#leave-focus').click();
  assert.equal(await same(tile, xiaomi), true);
  assert.equal(await same(peer, peerVideo), true);
  assert.equal(await count(), before);
  await page.locator('#stop-all').click();
  await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));
  await page.reload();
  assert.equal(await page.locator('#live-engine').inputValue(), 'xiaomi');
}

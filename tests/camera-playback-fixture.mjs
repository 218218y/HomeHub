import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export async function clickCameraControl(card, name) {
  await card.locator('.tile-screen').hover();
  if (['size', 'settings', 'record'].includes(name)) {
    const more = card.locator('[data-action=more]');
    if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
  }
  await card.locator(`[data-action="${name}"]`).click();
}

// The first fresh frame sets data-state=live synchronously, but a React
// portal may still be hidden until its next commit. Wait for each actual
// control, then keep the original size and containment requirements.
export async function assertRecoveredPlaybackControls(tile) {
  for (const name of ['sound', 'more', 'fullscreen', 'size']) {
    if (name === 'size') {
      const more = tile.locator('[data-action=more]');
      if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
    }
    const button = tile.locator(`[data-action="${name}"]`);
    await button.waitFor({ state: 'visible' }).catch(error => {
      throw new Error(`Camera ${name} control did not become visible after playback recovery`, { cause: error });
    });
    assert.equal(await button.isVisible(), true, `${name} is visible`);
    assert.ok((await button.boundingBox()).width >= 28, `${name} has a usable width`);
    assert.equal(
      await button.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const card = el.closest('.camera-card').getBoundingClientRect();
        return rect.left >= card.left && rect.right <= card.right;
      }),
      true,
      `${name} stays within the camera tile`,
    );
  }
  await tile.locator('[data-action=more]').click();
}

export async function installMockLiveTransport(page, mount = '', recordingSource, sourceModule = false) {
  await page.route(
    url =>
      !url.search &&
      (sourceModule
        ? url.pathname.endsWith('/apps/camera/public/mse-player.js')
        : url.pathname === `${mount}/assets/mse-player.js`),
    route =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `
      export { observeLiveFrames } from './mse-player.js?real=1';
      export function createMsePlayer(Source, layer, path, visible, failed, direct, initialSound = false) {
        const video = document.createElement('video');
        video.muted = !initialSound; video.playsInline = true;
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 90;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const session = { path, direct, closed: false, freeze: false, fail: failed };
        const draw = () => { if (!session.freeze) { ctx.fillStyle = frame++ % 2 ? '#456' : '#789'; ctx.fillRect(0, 0, 160, 90); } };
        draw();
        const stream = canvas.captureStream(20);
        const timer = setInterval(draw, 50);
        const sessions = window.fixtureSessions ??= [];
        sessions.push(session);
        video.srcObject = stream; layer.append(video); void video.play().catch(() => {});
        return { video, recordingSource: direct ? ${JSON.stringify(recordingSource)} : undefined,
          mediaAfter() { return !session.closed && !session.freeze; },
          resume() { void video.play().catch(() => {}); }, ondisconnect() {
          if (session.closed) return;
          session.closed = true; clearInterval(timer); stream.getTracks().forEach(track => track.stop());
          video.pause(); video.srcObject = null; video.remove();
        } };
      }`,
      }),
  );
}

// Real browser/video DOM and frame callbacks, but no physical camera or network
// decoder. The transport factory is the only replaced module export.
export async function exerciseCameraPlayback(page, mount, id, peerId, allIds, sharedIds) {
  await page.route(
    url => url.pathname === `${mount}/api/devices/${id}/control`,
    route => {
      const { tab, owner, release } = route.request().postDataJSON();
      assert.match(tab, /^[a-f0-9-]{36}$/);
      assert.match(owner, /^[a-f0-9-]{36}$/);
      assert.equal(route.request().headers()['x-camera-action'], 'control');
      return route.fulfill({ json: release ? {} : { ticket: 'a'.repeat(48) } });
    },
  );
  await installMockLiveTransport(page, mount);
  const moves = [];
  await page.route(
    url => url.pathname === `${mount}/api/devices/${id}/step`,
    async route => {
      moves.push(route.request().postDataJSON().direction);
      assert.ok(new URL(route.request().url()).searchParams.get('view'));
      await route.fulfill({ json: { sent: true } });
    },
  );
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.reload();
  const card = key => page.locator(`.camera-card[data-id="${key}"]`);
  const tile = card(id),
    peer = card(peerId);
  const action = (item, name) => item.locator(`[data-action="${name}"]`);
  const live = (key, engine) =>
    page.waitForFunction(
      ({ key, engine }) => {
        const el = document.querySelector(`.camera-card[data-id="${key}"]`);
        return el?.dataset.state === 'live' && el.dataset.engine === engine;
      },
      { key, engine },
    );
  const same = (item, original) =>
    item.locator('.video-layer video').evaluate((video, prior) => video === prior, original);
  const choose = async engine => {
    await page.locator('.view-settings > summary').click();
    await page.locator('#live-engine').selectOption(engine);
    await page.locator('.view-settings > summary').click();
  };
  const count = () => page.evaluate(() => window.fixtureSessions.length);
  const screen = tile.locator('.tile-screen');
  const assertCentredPlayback = async () => {
    const offset = await screen.evaluate(picture => {
      const p = picture.getBoundingClientRect();
      const b = picture.querySelector('[data-action="play"]').getBoundingClientRect();
      return {
        x: b.x + b.width / 2 - p.x - p.width / 2,
        y: b.y + b.height / 2 - p.y - p.height / 2,
        width: b.width,
        height: b.height,
      };
    });
    assert.ok(offset.width > 0 && offset.height > 0, 'The playback button has a layout box');
    assert.ok(Math.abs(offset.x) <= 1, 'Playback stays horizontally centred in the picture');
    assert.ok(Math.abs(offset.y) <= 1, 'Playback stays vertically centred in the picture');
  };
  const full = async expected => {
    await screen.dblclick({ position: { x: 85, y: 65 } });
    await page.waitForFunction(expected => Boolean(document.fullscreenElement) === expected, expected);
    await assertCentredPlayback();
  };
  await page.locator('#columns').selectOption('3');
  await assertCentredPlayback();
  await action(tile, 'play').click();
  await action(peer, 'play').click();
  await Promise.all([live(id, 'go2rtc'), live(peerId, 'go2rtc')]);
  await assertCentredPlayback();
  const original = await tile.locator('.video-layer video').elementHandle();
  const peerVideo = await peer.locator('.video-layer video').elementHandle();
  assert.equal(await count(), 2);
  assert.equal(await action(tile, 'edit').isVisible(), false);
  const priorOrder = await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id));
  const tileBounds = await screen.boundingBox();
  const peerBounds = await peer.locator('.tile-screen').boundingBox();
  await page.mouse.move(tileBounds.x + tileBounds.width * 0.34, tileBounds.y + tileBounds.height * 0.34);
  await page.mouse.down();
  await page.locator('.camera-drag-preview canvas').waitFor();
  await page.mouse.move(peerBounds.x + peerBounds.width / 2, peerBounds.y + peerBounds.height / 2);
  await page.waitForFunction(
    peerId => document.querySelector('.camera-card.reorder-target')?.dataset.id === peerId,
    peerId,
  );
  assert.deepEqual(
    await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id)),
    priorOrder,
  );
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.deepEqual(
    await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id)),
    priorOrder,
  );
  assert.equal(await same(tile, original), true);
  assert.equal(await same(peer, peerVideo), true);
  const playback = tile.locator('.playback');
  const revealPlayback = async () => {
    // Move to two different points so a stationary pointer cannot satisfy this check.
    await screen.hover({ position: { x: 85, y: 65 } });
    await screen.hover({ position: { x: 130, y: 100 } });
    await page.waitForFunction(
      el => {
        const style = getComputedStyle(el);
        return (
          Number(style.opacity) > 0.9 &&
          style.pointerEvents === 'auto' &&
          getComputedStyle(el.querySelector('button')).pointerEvents === 'auto'
        );
      },
      await playback.elementHandle(),
    );
  };
  await revealPlayback();
  for (let i = 0; i < 3; i++) {
    await full(true);
    assert.equal(await tile.locator('.ptz-controls').isVisible(), false);
    assert.equal(await action(tile, 'focus').isVisible(), true);
    assert.equal(await same(tile, original), true);
    if (!i) {
      await revealPlayback();
      await page.waitForFunction(
        el => {
          const style = getComputedStyle(el);
          return (
            Number(style.opacity) < 0.05 &&
            style.pointerEvents === 'none' &&
            getComputedStyle(el.querySelector('button')).pointerEvents === 'none'
          );
        },
        await playback.elementHandle(),
        { timeout: 5000 },
      );
      await revealPlayback();
    }
    await full(false);
    assert.equal(await same(tile, original), true);
    assert.equal(await same(peer, peerVideo), true);
  }
  assert.equal(await count(), 2);
  await full(true);
  await clickCameraControl(tile, 'focus');
  await page.waitForFunction(() => !document.fullscreenElement);
  await live(id, 'xiaomi');
  await assertCentredPlayback();
  assert.equal(await same(tile, original), false);
  await screen.hover();
  const pad = tile.locator('.ptz-arrows');
  const restingPad = await pad.evaluate(node => {
    const style = getComputedStyle(node);
    return {
      image: style.backgroundImage,
      alpha: Number(style.backgroundColor.split(',').at(-1)?.trim().replace(')', '')),
    };
  });
  assert.equal(restingPad.image, 'none');
  assert.ok(restingPad.alpha > 0 && restingPad.alpha < 0.45);
  const { x, y, width, height } = await pad.boundingBox();
  for (const [direction, dx, dy] of [
    ['up', 0.68, 0.14],
    ['left', 0.14, 0.68],
    ['right', 0.86, 0.32],
    ['down', 0.32, 0.86],
  ]) {
    const point = { x: x + width * dx, y: y + height * dy };
    await page.mouse.move(point.x, point.y);
    assert.equal(
      await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.dataset.direction, point),
      direction,
    );
    const sector = pad.locator(`[data-direction="${direction}"]`);
    assert.notEqual(await sector.evaluate(button => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.ok(
      await pad
        .locator(`button:not([data-direction="${direction}"])`)
        .evaluateAll(buttons =>
          buttons.every(button => getComputedStyle(button).backgroundColor === 'rgba(0, 0, 0, 0)'),
        ),
    );
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === `${mount}/api/devices/${id}/step`),
      page.mouse.click(point.x, point.y),
    ]);
    await tile.locator('.ptz-controls:not([aria-busy])').waitFor();
  }
  assert.deepEqual(moves, ['up', 'left', 'right', 'down']);
  // Every one of the quick presses moves the camera, although the browser counts them as double and triple clicks.
  const arrow = { x: x + width * 0.14, y: y + height * 0.5 };
  await page.mouse.move(arrow.x, arrow.y);
  for (let clickCount = 1; clickCount <= 4; clickCount++) {
    await page.mouse.down({ clickCount });
    await page.mouse.up({ clickCount });
  }
  await tile.locator('.ptz-controls:not([aria-busy])').waitFor();
  assert.deepEqual(moves.splice(4), Array(4).fill('left'));
  // A held button moves until it is released, also when the pointer has left the pad meanwhile.
  const stepsReach = async count => {
    while (moves.length < count)
      await page.waitForResponse(response => new URL(response.url()).pathname === `${mount}/api/devices/${id}/step`);
  };
  await page.mouse.down();
  await stepsReach(7);
  await page.mouse.move(x - 40, y - 40);
  await stepsReach(9);
  await page.mouse.up();
  await tile.locator('.ptz-controls:not([aria-busy])').waitFor();
  const released = moves.length;
  await delay(600);
  assert.equal(moves.length, released, 'the camera stops with the button');
  assert.ok(moves.splice(4).every(direction => direction === 'left'));
  await tile.locator('[data-direction="up"]').focus();
  await tile.locator('[data-direction="up"]').dispatchEvent('keydown', { key: 'ArrowUp', repeat: true });
  assert.equal(moves.length, 4, 'holding an arrow does not repeat a movement');
  await page.locator('#leave-focus').click();
  await live(id, 'go2rtc');
  assert.equal(await same(peer, peerVideo), true);
  await choose('xiaomi');
  await live(id, 'xiaomi');
  // Movement controls are a React portal, not part of the synchronous card state.
  await tile.locator('.ptz-controls').waitFor({ state: 'visible' });
  assert.equal(await action(tile, 'focus').isVisible(), false);
  const currentSession = key =>
    page.evaluateHandle(
      key =>
        window.fixtureSessions.find(
          session => !session.closed && new URL(session.path, location.href).searchParams.get('id') === key,
        ),
      key,
    );
  const temporary = await currentSession(id);
  const lostVideo = await tile.locator('.video-layer video').elementHandle();
  const beforeRetry = await count();
  await temporary.evaluate(session => session.fail('connectionClosed'));
  await lostVideo.waitForElementState('hidden');
  await live(id, 'xiaomi');
  assert.equal(await count(), beforeRetry + 1);
  assert.equal(await same(peer, peerVideo), true);
  await temporary.evaluate(session => session.fail('connectionClosed'));
  assert.equal(await count(), beforeRetry + 1);
  const returning = await currentSession(id);
  const returningVideo = await tile.locator('.video-layer video').elementHandle();
  const stateOnReturn = await returning.evaluate((session, cameraId) => {
    session.freeze = true;
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    // The browser can present an already queued canvas frame before the next
    // automation call. Read the state in the event's own task.
    return document.querySelector(`.camera-card[data-id="${cameraId}"]`).dataset.state;
  }, id);
  assert.equal(stateOnReturn, 'loading');
  assert.equal(await same(tile, returningVideo), true);
  await returning.evaluate(session => {
    session.freeze = false;
  });
  await live(id, 'xiaomi');
  await assertRecoveredPlaybackControls(tile);
  const smallWidth = (await tile.locator('[data-direction="up"]').boundingBox()).width;
  const xiaomi = await tile.locator('.video-layer video').elementHandle();
  const before = await count();
  await full(true);
  assert.equal(await same(tile, xiaomi), true);
  assert.ok((await tile.locator('[data-direction="up"]').boundingBox()).width > smallWidth);
  assert.equal(await action(tile, 'focus').isVisible(), false);
  await full(false);
  assert.equal(await same(tile, xiaomi), true);
  assert.equal(await same(peer, peerVideo), true);
  assert.equal(await count(), before);
  await assertCentredPlayback();
  // The centred button must still stop just this stream, and then restart it.
  await clickCameraControl(tile, 'play');
  await page.waitForFunction(id => {
    const card = document.querySelector(`.camera-card[data-id="${id}"]`);
    return !card.hasAttribute('data-wanted') && !card.querySelector('.video-layer video');
  }, id);
  await assertCentredPlayback();
  assert.equal(await same(peer, peerVideo), true);
  await action(tile, 'play').click();
  await live(id, 'xiaomi');
  await assertCentredPlayback();
  assert.equal(await same(peer, peerVideo), true);
  await page.locator('#stop-all').click();
  await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));
  await page.reload();
  assert.equal(await page.locator('#live-engine').inputValue(), 'xiaomi');
  await page.locator('.view-settings > summary').click();
  await page.locator('#stream-policy').selectOption('balanced');
  await page.locator('.cameras-main').click({ position: { x: 2, y: 2 } });
  assert.equal(await page.locator('.view-settings').getAttribute('open'), null);
  await page.reload();
  assert.equal(await page.locator('#stream-policy').inputValue(), 'balanced');
  await page.locator('.view-settings > summary').click();
  await page.locator('#stream-policy').selectOption('keep');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.view-settings').getAttribute('open'), null);
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.locator('#columns').selectOption('2');
  const lowest = page.locator('.camera-card').last();
  const lowestId = await lowest.getAttribute('data-id');
  assert.equal(await lowest.evaluate(card => card.getBoundingClientRect().top >= innerHeight), true);
  await page.locator('#start-all').click();
  await page.waitForFunction(ids => {
    const opened = new Set(
      window.fixtureSessions
        ?.filter(session => !session.closed)
        .map(session => new URL(session.path, location.href).searchParams.get('id')),
    );
    return ids.every(id => opened.has(id));
  }, allIds);
  await page.waitForFunction(id => {
    const card = document.querySelector(`.camera-card[data-id="${id}"]`);
    const video = card.querySelector('.video-layer video');
    return card.getBoundingClientRect().top >= innerHeight && video?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  }, lowestId);
  const offscreenVideo = await lowest.locator('.video-layer video').elementHandle();
  await lowest.scrollIntoViewIfNeeded();
  await live(lowestId, sharedIds.has(lowestId) ? 'go2rtc' : 'xiaomi');
  assert.equal(await same(lowest, offscreenVideo), true);
  await page.setViewportSize({ width: 1560, height: 1650 });
  await page.locator('#columns').selectOption('4');
  await Promise.all(allIds.map(key => live(key, sharedIds.has(key) ? 'go2rtc' : 'xiaomi')));
  assert.ok((await page.evaluate(() => window.fixtureSessions.filter(s => s.direct && !s.closed).length)) > 5);
  // A stream keeps running while another room is shown, so its tile returns as it was.
  const unsettled = await page.evaluate(async () => {
    const [everywhere, room] = document.querySelectorAll('.camera-room-tab');
    const cards = [...document.querySelectorAll('.camera-card')];
    room.click();
    await new Promise(resolve => setTimeout(resolve, 600));
    const away = cards.filter(card => card.hidden);
    everywhere.click();
    const seen = new Set();
    const until = performance.now() + 600;
    do {
      for (const card of away) if (card.hidden || card.dataset.state !== 'live') seen.add(card.dataset.id);
      await new Promise(requestAnimationFrame);
    } while (performance.now() < until);
    return { away: away.length, seen: [...seen] };
  });
  assert.deepEqual(unsettled, { away: allIds.length - 1, seen: [] });
  await page.route(
    url => url.pathname === mount + '/health',
    route => route.fulfill({ json: { go2rtc: { version: '1.11.0' } } }),
  );
  await page.locator('.view-settings > summary').click();
  const download = page.waitForEvent('download');
  await page.locator('#save-playback-report').click();
  const report = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  assert.equal(report.go2rtcVersion, '1.11.0');
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.activePlayers, allIds.length);
  assert.equal(report.batch.presented, allIds.length);
  assert.ok(report.batch.allMs >= report.batch.firstMs);
  const direct = report.channels.find(channel => channel.path === 'xiaomi-mse');
  assert.ok(direct.firstFrameMs >= 0 && direct.queueMs >= 0);
  assert.ok(report.channels.every(channel => !('id' in channel || 'name' in channel || 'url' in channel)));
  await page.locator('.view-settings > summary').click();
  await screen.hover();
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `${mount}/api/devices/${id}/step`),
    tile.locator('[data-direction="up"]').press('ArrowUp'),
  ]);
  assert.deepEqual(moves, ['up', 'left', 'right', 'down', 'up']);
  const steady = await tile.locator('.video-layer video').elementHandle();
  const frozen = await peer.locator('.video-layer video').elementHandle();
  await page.evaluate(peerId => {
    const session = window.fixtureSessions.find(
      entry => !entry.closed && new URL(entry.path, location.href).searchParams.get('id') === peerId,
    );
    session.freeze = true;
  }, peerId);
  await peer.getByText('ממתין לחידוש הווידאו…', { exact: true }).waitFor({ timeout: 7000 });
  await frozen.waitForElementState('hidden', { timeout: 11000 });
  await live(peerId, 'go2rtc');
  assert.equal(await same(tile, steady), true);
  await page.locator('.view-settings > summary').click();
  const recoveryDownload = page.waitForEvent('download');
  await page.locator('#save-playback-report').click();
  const recoveredReport = JSON.parse(await readFile(await (await recoveryDownload).path(), 'utf8'));
  const recovered = recoveredReport.channels.find(channel => channel.totals.failures.playbackStalled === 1);
  assert.equal(recovered.previousAttempt.reason, 'playbackStalled');
  assert.equal(recovered.totals.freezeCount, 1);
  assert.ok(recovered.totals.watchMs > 0 && recovered.totals.freezeMs > 0);
  await page.locator('.view-settings > summary').click();
  const playingSound = await peer.locator('.video-layer video').elementHandle();
  assert.equal(await steady.evaluate(video => video.muted), false);
  assert.equal(await playingSound.evaluate(video => video.muted), false);
  await clickCameraControl(tile, 'sound');
  assert.equal(await steady.evaluate(video => video.muted), true);
  await tile.locator('[data-action=sound][aria-pressed="false"]').waitFor();
  assert.equal(await playingSound.evaluate(video => video.muted), false);
  await clickCameraControl(tile, 'sound');
  assert.equal(await steady.evaluate(video => video.muted), false);
  await tile.locator('[data-action=sound][aria-pressed="true"]').waitFor();
  await page.locator('.view-settings > summary').click();
  const audioDefault = page.locator('#audio-by-default');
  assert.equal(await audioDefault.isChecked(), true);
  await audioDefault.uncheck();
  assert.equal(await steady.evaluate(video => video.muted), true);
  assert.equal(await playingSound.evaluate(video => video.muted), true);
  assert.equal(
    await page.evaluate(() => JSON.parse(localStorage.getItem('camera-hub.layout.v1')).audioByDefault),
    false,
  );
  await audioDefault.check();
  assert.equal(await steady.evaluate(video => video.muted), false);
  assert.equal(await playingSound.evaluate(video => video.muted), false);
  await page.locator('.view-settings > summary').click();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));
  assert.equal(await page.locator('.camera-card video').count(), 0);
  assert.equal(await playingSound.evaluate(video => video.paused && !video.srcObject), true);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await Promise.all(allIds.map(key => live(key, sharedIds.has(key) ? 'go2rtc' : 'xiaomi')));
  assert.equal(await peer.locator('.video-layer video').evaluate(video => video.muted), false);
  // Leave the streams active: the caller tests the recordings navigation.
}

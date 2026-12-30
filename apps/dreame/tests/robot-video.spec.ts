import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import type { Frame, Page } from '@playwright/test';
import type { Snapshot } from '../packages/api-contracts';
import { device, mockBridge, sites } from './support/dreame-page';

const withVideo = { ...device, camera: true, video: true };
const kinds = { picture: 0, whole: 1, codec: 2, end: 3 };

function framed(kind: number, time: number, content: Uint8Array) {
  const head = Buffer.alloc(9);
  head.writeUInt32BE(content.length);
  head[4] = kind;
  head.writeUInt32BE(time, 5);
  return Buffer.concat([head, content]);
}

/** A whole picture and nine that need it. The robot sends H.264; every browser of the tests can write VP8. */
const encoded = (page: Page) =>
  page.evaluate(async () => {
    const parts: { whole: boolean; data: number[] }[] = [];
    const encoder = new VideoEncoder({
      error: error => console.error(error),
      output: chunk => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        parts.push({ whole: chunk.type === 'key', data: [...data] });
      },
    });
    encoder.configure({ codec: 'vp8', width: 864, height: 480, latencyMode: 'realtime' });
    const canvas = new OffscreenCanvas(864, 480);
    const context = canvas.getContext('2d')!;
    for (let n = 0; n < 10; n++) {
      context.fillStyle = '#29704f';
      context.fillRect(0, 0, 864, 480);
      const picture = new VideoFrame(canvas, { timestamp: n * 66_000 });
      encoder.encode(picture, { keyFrame: n === 0 });
      picture.close();
    }
    await encoder.flush();
    return parts;
  });

type Options = { key?: string; snapshot?: Partial<Snapshot> };

/** A robot whose code is 4821, its video on a real connection, and its drive. */
async function mockVideo(page: Page, { key = '1:abc', snapshot }: Options = {}) {
  await mockBridge(page, { phase: 'idle', device: withVideo, ...snapshot });
  const sent: { action: string; code?: string; key?: string }[] = [];
  const drives: string[] = [];
  const viewers = new Set<ServerResponse>();
  let parts: Awaited<ReturnType<typeof encoded>> = [];
  let saved = key;
  let sending = true;
  let opened = 0;
  const server = createServer((_, response) => {
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    viewers.add(response);
    let count = 0;
    const timer = setInterval(() => {
      if (!sending || !parts.length) return;
      const part = parts[count % parts.length]!;
      const time = count++ * 66;
      if (part.whole) response.write(framed(kinds.codec, time, Buffer.from('vp8')));
      response.write(framed(part.whole ? kinds.whole : kinds.picture, time, Uint8Array.from(part.data)));
    }, 66);
    response.on('close', () => {
      clearInterval(timer);
      viewers.delete(response);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await page.route('**/api/v1/camera/video/*', route => route.continue({ url: `http://127.0.0.1:${port}/` }));
  await page.route('**/api/v1/camera', route => {
    const request = route.request().postDataJSON();
    sent.push(request);
    if (request.action === 'videoKey') {
      if (request.key !== '1:abc') return route.fulfill({ json: { state: 'keyRefused' } });
      saved = request.key;
      return route.fulfill({ json: { state: 'keySaved' } });
    }
    return route.fulfill({
      json: !saved
        ? { state: 'keyNeeded' }
        : !request.code
          ? { state: 'codeNeeded' }
          : request.code === '4821'
            ? { state: 'open', session: `video-${++opened}` }
            : { state: 'codeRefused', triesLeft: 4 },
    });
  });
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    const { action } = route.request().postDataJSON();
    drives.push(action);
    return route.fulfill({
      json:
        action === 'arm' ? { lease: 'lease' } : action === 'stop' ? { state: 'stopAcknowledged' } : { accepted: true },
    });
  });
  // Encoding needs a page of a secure address, and the test opens its own only later.
  await page.route('**/encoder.html', route => route.fulfill({ contentType: 'text/html', body: '<p>' }));
  await page.goto('/encoder.html');
  parts = await encoded(page);
  return {
    sent,
    drives,
    viewers,
    pause: (paused: boolean) => (sending = !paused),
    end: (reason: string) => viewers.forEach(viewer => viewer.end(framed(kinds.end, 0, Buffer.from(reason)))),
    drop: () => viewers.forEach(viewer => viewer.destroy()),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function videoWindow(page: Page | Frame) {
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const video = dialog.getByRole('region', { name: 'Live video' });
  const view = video.locator('.robot-camera-view');
  return { dialog, video, picture: video.getByRole('img', { name: 'Live video' }), view };
}

async function enterCode(page: Page | Frame, code = '4821') {
  const { video } = videoWindow(page);
  await video.getByLabel('Camera code').fill(code);
  await video.getByRole('button', { name: 'Open the camera' }).click();
}

const launcher = (page: Page | Frame) => page.locator('.dashboard .drive-launcher', { hasText: 'Live video' });

for (const [place, openPage] of Object.entries(sites))
  test(`the main screen opens the video, and the arrows drive while it runs ${place}`, async ({ page }) => {
    const robot = await mockVideo(page);
    const frame = await openPage(page);
    await launcher(frame).click();
    const { dialog, video, picture, view } = videoWindow(frame);
    await enterCode(frame, '1111');
    await expect(video.getByRole('alert')).toContainText('Attempts left: 4.');
    await enterCode(frame);
    await expect(view).toHaveAttribute('data-outdated', 'false');
    // What is drawn is what was sent.
    const colour = await picture.evaluate((canvas: HTMLCanvasElement) => {
      const [red, green, blue] = canvas.getContext('2d')!.getImageData(400, 200, 1, 1).data;
      return { size: [canvas.width, canvas.height], green: green! > red! + 30 && green! > blue! + 10 };
    });
    expect(colour).toEqual({ size: [864, 480], green: true });
    // The map stays beside it, smaller.
    const [large, small] = [await view.boundingBox(), await dialog.locator('.drive-map').boundingBox()];
    expect(large!.width * large!.height).toBeGreaterThan(3 * small!.width * small!.height);

    await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
    await page.keyboard.down('ArrowLeft');
    await expect(dialog.getByRole('button', { name: 'Turn left' })).toHaveAttribute('data-held', 'true');
    await expect.poll(() => robot.drives.length).toBeGreaterThan(1);
    await page.keyboard.up('ArrowLeft');
    await expect.poll(() => robot.drives.at(-1)).toBe('rest');
    await expect(view).toHaveAttribute('data-outdated', 'false');
    expect(robot.viewers.size).toBe(1);
    expect(robot.sent).toEqual([
      { action: 'video' },
      { action: 'video', code: '1111' },
      { action: 'video', code: '4821' },
    ]);

    // Closing the window ends the video and forgets the code.
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => robot.viewers.size).toBe(0);
    await launcher(frame).click();
    await expect(video.getByLabel('Camera code')).toBeFocused();
    robot.close();
  });

test('the drive window switches between map, video and photos with one code', async ({ page }) => {
  const robot = await mockVideo(page);
  await page.goto('/');
  await page.locator('.dashboard .drive-launcher', { hasText: 'Manual drive' }).click();
  const { dialog, video, view } = videoWindow(page);
  await expect(video).toHaveCount(0);
  const map = await dialog.locator('.drive-map svg').first().elementHandle();
  const button = dialog.getByRole('button', { name: 'Live video' });
  await button.click();
  await enterCode(page);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  await dialog.getByRole('button', { name: 'Camera photos' }).click();
  await expect.poll(() => robot.viewers.size).toBe(0);
  await expect(video).toHaveCount(0);
  const photos = () => robot.sent.filter(({ action }) => action === 'open');
  await expect.poll(photos).toEqual([{ action: 'open', code: '4821' }]);
  await button.click();
  await expect(view).toHaveAttribute('data-outdated', 'false');
  await button.click();
  await expect(video).toHaveCount(0);
  // The map is the same one all the time, with its zoom.
  expect(await map!.evaluate(element => element.isConnected)).toBe(true);
  robot.close();
});

test('a video that breaks off comes back by itself, and one taken over elsewhere does not', async ({ page }) => {
  const robot = await mockVideo(page);
  await page.goto('/');
  await launcher(page).click();
  const { video, view } = videoWindow(page);
  await enterCode(page);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  // An old picture is never shown as a new one.
  robot.pause(true);
  await expect(video.getByRole('status')).toHaveText('The picture is late. Connecting again…');
  await expect(view).toHaveAttribute('data-outdated', 'true');
  robot.pause(false);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  robot.drop();
  await expect(view).toHaveAttribute('data-outdated', 'true');
  await expect(view).toHaveAttribute('data-outdated', 'false');
  expect(robot.sent.slice(1)).toEqual(Array(2).fill({ action: 'video', code: '4821' }));
  robot.end('replaced');
  await expect(video.getByRole('alert')).toContainText('opened in another page');
  await page.waitForTimeout(1500);
  expect(robot.sent).toHaveLength(3);
  await video.getByRole('button', { name: 'Retry' }).click();
  await expect(view).toHaveAttribute('data-outdated', 'false');
  robot.close();
});

test('the key is asked for once, and a wrong one is not kept', async ({ page }) => {
  const robot = await mockVideo(page, { key: '' });
  await page.goto('/');
  await launcher(page).click();
  const { video, view } = videoWindow(page);
  const field = video.getByLabel('Video key');
  const save = video.getByRole('button', { name: 'Save the key' });
  await field.fill('without-colon');
  await expect(save).toBeDisabled();
  await field.fill('1:other');
  await save.click();
  await expect(video.getByRole('alert')).toContainText('did not accept the key');
  await field.fill(' 1:abc ');
  await save.click();
  await enterCode(page);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  robot.close();
});

test('the video can be watched while the robot cleans, and a robot without it offers none', async ({ page }) => {
  const robot = await mockVideo(page, { snapshot: { phase: 'cleaning' } });
  await page.goto('/');
  await launcher(page).click();
  await enterCode(page);
  await expect(videoWindow(page).view).toHaveAttribute('data-outdated', 'false');
  expect(robot.drives).toEqual([]);
  robot.close();
  await mockBridge(page, { phase: 'idle', device: { ...device, camera: true } });
  await page.goto('/');
  await expect(page.locator('.dashboard .drive-launcher')).toHaveCount(1);
});

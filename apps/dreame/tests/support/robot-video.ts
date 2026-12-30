import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Frame, Page } from '@playwright/test';
import type { Snapshot } from '../../packages/api-contracts';
import { device, mockBridge } from './dreame-page';

const withVideo = { ...device, camera: true, video: true };
const kinds = { picture: 0, whole: 1, codec: 2, end: 3, soundForm: 4, sound: 5 };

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

/** A tone, as the robot sends it: 66 milliseconds of A-law at 16 kHz. */
const tone = Buffer.from(Array.from({ length: 1056 }, (_, at) => (at % 32 < 16 ? 0x25 : 0xa5)));
const soundForm = { codec: 'alaw', sampleRate: 16_000, numberOfChannels: 1, description: null };

type Options = { key?: string; snapshot?: Partial<Snapshot> };

/** A robot whose code is 4821, its video on a real connection, and its drive. */
export async function mockVideo(page: Page, { key = '1:abc', snapshot }: Options = {}) {
  await mockBridge(page, { phase: 'idle', device: withVideo, ...snapshot });
  const sent: { action: string; code?: string; key?: string; session?: string }[] = [];
  // What the robot hears, one entry for each request, and why it does not come into a conversation.
  const heard: Buffer[] = [];
  let refusal: string | undefined;
  let listens = true;
  // The robot sends the sound of its room only during a conversation.
  let talking = false;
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
    let described = false;
    const timer = setInterval(() => {
      if (!sending || !parts.length) return;
      const part = parts[count % parts.length]!;
      const time = count++ * 66;
      if (talking) {
        if (!described) response.write(framed(kinds.soundForm, time, Buffer.from(JSON.stringify(soundForm))));
        described = true;
        response.write(framed(kinds.sound, time, tone));
      }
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
  await page.route('**/api/v1/camera/talk/*', route => {
    heard.push(route.request().postDataBuffer() ?? Buffer.alloc(0));
    return route.fulfill({ status: listens ? 204 : 410 });
  });
  await page.route('**/api/v1/camera', route => {
    const request = route.request().postDataJSON();
    sent.push(request);
    if (request.action === 'talk' && refusal)
      return route.fulfill({ status: 502, json: { reason: refusal, notSent: false } });
    if (request.action.startsWith('talk')) talking = request.action === 'talk';
    if (request.action === 'talk') return route.fulfill({ json: { state: 'open' } });
    if (request.action === 'talkEnd') return route.fulfill({ json: { state: 'ended' } });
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
    heard,
    refuse: (reason?: string) => (refusal = reason),
    leave: () => (listens = false),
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

export function videoWindow(page: Page | Frame) {
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const video = dialog.getByRole('region', { name: 'Live video' });
  const view = video.locator('.robot-camera-view');
  return { dialog, video, picture: video.getByRole('img', { name: 'Live video' }), view };
}

export async function enterCode(page: Page | Frame, code = '4821') {
  const { video } = videoWindow(page);
  await video.getByLabel('Camera code').fill(code);
  await video.getByRole('button', { name: 'Open the camera' }).click();
}

export const launcher = (page: Page | Frame) => page.locator('.dashboard .drive-launcher', { hasText: 'Live video' });

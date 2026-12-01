
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const start = 1796040000;
const type = 'video/mp4; codecs="avc1.42c00a"';
const fixture = await readFile(new URL('fixtures/archive-blue.mp4', import.meta.url));

function boxes(bytes) {
  const result = [];
  for (let offset = 0; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    assert.ok(size >= 8 && offset + size <= bytes.length);
    result.push([bytes.toString('ascii', offset + 4, offset + 8), bytes.subarray(offset, offset + size)]);
    offset += size;
  }
  return result;
}

const init = Buffer.concat(boxes(fixture).filter(([kind]) => ['ftyp', 'moov'].includes(kind)).map(([, box]) => box));
const media = Buffer.concat(boxes(fixture).filter(([kind]) => ['moof', 'mdat'].includes(kind)).map(([, box]) => box));

function frame(kind, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(5);
  header.write(kind);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

const markup = '<div id="screen"><video muted playsinline hidden></video><div class="archive-placeholder"><p>בחרו הקלטה</p></div></div>' +
  '<div id="controls"><input type="range"><span class="recording-elapsed"></span><span class="recording-total"></span>' +
  '<button class="recording-play"><svg><use></use></svg></button><button class="recording-audio"><svg><use></use></svg></button></div>' +
  '<p id="status"></p><button id="download"><span></span></button><p id="downloadStatus"></p>';
const bootstrap = String.raw`
import { recordingPlayer } from '/recording-player.js';
window.ends = [];
window.positions = [];
window.player = recordingPlayer({
  screen: document.querySelector('#screen'), controls: document.querySelector('#controls'),
  status: document.querySelector('#status'), download: document.querySelector('#download'),
  downloadStatus: document.querySelector('#downloadStatus'),
  onPosition: value => window.positions.push(value),
  onSeek: () => {},
  onEnded: end => window.ends.push(end) && false,
});
`;

test('Camera archive decodes rolling fMP4 and stops stitching at failed boundary checks', { timeout: 35000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const requests = [];
  const lateRequested = Promise.withResolvers();
  const lateResponse = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const match = /^\/(join|legacy|tail|offset|init|late)\/(\d+)$/.exec(pathname);
    if (match) {
      const [, mode, key] = match;
      const at = Number(key);
      requests.push([mode, at]);
      if (mode === 'late' && at === start + 2) {
        lateRequested.resolve();
        await lateResponse.promise;
      }
      if (res.destroyed) return;
      const offer = mode !== 'legacy' && at < start + 4;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': type,
        'X-Camera-Start-Offset': mode === 'offset' && at === start + 2 ? '1000' : '0',
        ...(offer ? { 'X-Camera-Next-Window': '1:' + (at + 2) + ':2' } : {}) });
      const report = { start: at, firstMs: 0, lastMs: mode === 'tail' ? 1600 : 1960, maxGapMs: 40, speed: 1, reason: 'finished' };
      const initial = mode === 'init' && at === start + 2 ? Buffer.concat([init, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101])]) : init;
      // Put a header across writes, then coalesce media with the terminal frames.
      const packet = frame('M', initial);
      res.write(packet.subarray(0, 3));
      res.end(Buffer.concat([packet.subarray(3), frame('M', media), frame('A', Buffer.from(JSON.stringify(report))), frame('X')]));
      return;
    }
    if (pathname === '/') return res.writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html>' + markup + '<script type="module" src="/fixture.js"></script>');
    if (pathname === '/fixture.js' || pathname === '/runtime.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' })
      .end(pathname === '/fixture.js' ? bootstrap : "export const mount = '';");
    if (['/recording-player.js', '/video-zoom.js'].includes(pathname)) {
      return res.writeHead(200, { 'Content-Type': 'text/javascript' })
        .end(await readFile(new URL('../apps/camera/public' + pathname, import.meta.url)));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { lateResponse.resolve(); server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;

  async function open(mode) {
    const page = await browser.newPage();
    await page.goto(origin);
    await page.waitForFunction(() => window.player);
    await page.evaluate(({ mode, start, type }) => {
      if (!MediaSource.isTypeSupported(type)) throw new Error('Chromium needs H.264 fMP4 support');
      window.player.play({ start, duration: 2 }, '/' + mode + '/' + start + '?continuous=1');
    }, { mode, start, type });
    return page;
  }

  await t.test('three independent windows decode on one source and accept a buffered backward seek', async () => {
    const page = await open('join');
    try {
      await page.waitForFunction(() => document.querySelector('video').buffered.length === 1 &&
        document.querySelector('video').buffered.end(0) >= 5.99);
      const src = await page.locator('video').getAttribute('src');
      await page.evaluate(() => {
        const video = document.querySelector('video');
        function presented(_now, info) {
          window.lastPresented = info.mediaTime;
          video.requestVideoFrameCallback(presented);
        }
        video.requestVideoFrameCallback(presented);
      });
      await page.waitForFunction(() => window.lastPresented > 2.1);
      assert.equal(await page.locator('video').getAttribute('src'), src);
      assert.equal(await page.evaluate(start => window.player.seekBuffered(start + 1.02), start), true);
      await page.waitForFunction(start => Math.abs(window.player.instant - start - 1.02) < 0.25, start);
      assert.deepEqual(requests.filter(([mode]) => mode === 'join').map(([, at]) => at), [start, start + 2, start + 4]);
    } finally { await page.close(); }
  });

  for (const [mode, count] of [['legacy', 1], ['tail', 1], ['offset', 2], ['init', 2]]) {
    await t.test('preserves the existing fallback for ' + mode, async () => {
      const page = await open(mode);
      try {
        await page.waitForFunction(() => window.ends.length, null, { timeout: 8000 });
        assert.deepEqual(await page.evaluate(() => window.ends), [start + 2]);
        assert.equal(await page.locator('video').evaluate(video => video.duration), 2);
        assert.equal(requests.filter(([kind]) => kind === mode).length, count);
      } finally { await page.close(); }
    });
  }

  await t.test('a newer selection cancels the old continuation before it can append', async () => {
    const page = await open('late');
    try {
      await lateRequested.promise;
      await page.evaluate(start => window.player.play({ start: start + 10, duration: 2 }, '/legacy/' + (start + 10) + '?continuous=1'), start);
      lateResponse.resolve();
      await page.waitForFunction(() => window.ends.length, null, { timeout: 8000 });
      assert.deepEqual(await page.evaluate(() => window.ends), [start + 12]);
    } finally { await page.close(); }
  });
});

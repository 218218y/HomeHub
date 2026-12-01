const { existsSync } = require('node:fs');
const { parseArgs } = require('node:util');

async function measure() {
  const { values } = parseArgs({ options: {
    port: { type: 'string', default: process.env.CAMERA_HUB_PORT || '38737' },
    channel: { type: 'string' }, at: { type: 'string' },
    seconds: { type: 'string', default: '120' }, speed: { type: 'string', default: '1' },
    model: { type: 'string' },
  } });
  const port = Number(values.port), channel = Number(values.channel), seconds = Number(values.seconds);
  const rate = Number(values.speed), instant = Date.parse(values.at) / 1000;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isInteger(channel) || channel < 1 ||
      !Number.isInteger(seconds) || seconds < 5 || seconds > 14400 || ![0.5, 1, 4, 16].includes(rate) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(values.at ?? '') ||
      !Number.isInteger(instant) || instant <= 0 || instant > 0xffffffff ||
      (values.model !== undefined && !/^[\w.-]{1,60}$/.test(values.model))) {
    console.error('Use --channel 1 --at 2026-11-24T10:12:30+02:00 --seconds 120 --speed 1 [--port 38737] [--model model.code]');
    return 1;
  }

  const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
  const executablePath = process.env.BROWSER_PATH || [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ].find(file => existsSync(file));
  const origin = 'http://127.0.0.1:' + port;
  const health = await fetch(origin + '/health/live', { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!health.ok || (await health.json()).service !== 'camera-hub') {
    console.error('Expected Camera Hub on the selected loopback port.');
    return 1;
  }

  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    // Reach the production recordings selector without opening a recording.
    await page.goto(origin + '/cameras/recordings/');
    const selector = page.locator('#review-camera:enabled');
    await selector.waitFor({ timeout: 15000 });
    const camera = await selector.evaluate((select, channel) => select.options[channel - 1]?.value, channel);
    if (!/^[0-9a-f]{24}$/.test(camera ?? '')) {
      console.error('No archive-enabled camera at that position in the recordings selector.');
      return 1;
    }

    let windows = 0, sessionRequests = 0, rollingOffers = 0;
    const failures = {};
    let compression = 1;
    const bodyStatistics = [];
    const isWindow = (request) => {
      const url = new URL(request.url());
      return url.origin === origin && /\/archive\/\d+$/.test(url.pathname);
    };
    page.on('request', request => {
      if (isWindow(request)) windows++;
      if (new URL(request.url()).pathname.endsWith('/session')) sessionRequests++;
    });
    page.on('response', response => {
      if (!isWindow(response.request())) return;
      if (!response.ok()) failures[response.status()] = (failures[response.status()] ?? 0) + 1;
      const headers = response.headers();
      compression = Number(headers['x-camera-media-speed'] || 1);
      if (headers['x-camera-next-window']) rollingOffers++;
    });
    page.on('requestfinished', request => {
      if (isWindow(request)) bodyStatistics.push(request.sizes().then(size => size.responseBodySize, () => 0));
    });

    await page.exposeFunction('archiveCompression', () => compression);
    await page.addInitScript(requestedRate => {
      const entered = performance.now();
      document.addEventListener('DOMContentLoaded', () => {
        const video = document.querySelector('.archive-screen video');
        const select = document.querySelector('.recording-speed');
        if (!video || !select || !video.requestVideoFrameCallback) return;
        select.value = String(requestedRate);
        select.dispatchEvent(new Event('change'));
        const values = window.archiveMeasurement = { entered, firstFrameMs: null, presented: 0, largestFrameGapMs: 0,
          sources: 0, mediaSeconds: 0, droppedFrames: 0, waits: 0, waitMs: 0, waitingSince: null };
        let source, previous, sourceSpeed, lastFrame, previousDrops = 0, callback;
        function endWait(now) {
          if (values.waitingSince === null) return;
          values.waitMs += now - values.waitingSince;
          values.waitingSince = null;
        }
        video.addEventListener('waiting', () => {
          if (values.presented && !video.seeking && values.waitingSince === null) {
            values.waitingSince = performance.now();
            values.waits++;
          }
        });
        video.addEventListener('ended', () => endWait(performance.now()));
        async function presented(now, meta) {
          const current = video.srcObject ?? video.currentSrc;
          if (current !== source) {
            source = current;
            values.sources++;
            previous = undefined;
            previousDrops = 0;
            sourceSpeed = await window.archiveCompression();
          }
          const dropped = video.getVideoPlaybackQuality().droppedVideoFrames;
          values.droppedFrames += Math.max(0, dropped - previousDrops);
          previousDrops = dropped;
          if (previous !== undefined) values.mediaSeconds += Math.max(0, meta.mediaTime - previous) * sourceSpeed;
          previous = meta.mediaTime;
          if (lastFrame !== undefined) values.largestFrameGapMs = Math.max(values.largestFrameGapMs, now - lastFrame);
          lastFrame = now;
          values.firstFrameMs ??= now - entered;
          values.presented++;
          endWait(now);
          callback = video.requestVideoFrameCallback(presented);
        }
        values.stop = () => {
          video.cancelVideoFrameCallback(callback);
          endWait(performance.now());
          const { entered, stop, waitingSince, ...statistics } = values;
          return { ...statistics, elapsedMs: performance.now() - entered };
        };
        callback = video.requestVideoFrameCallback(presented);
      }, { once: true });
    }, rate);

    await page.goto(origin + '/cameras/recordings/?camera=' + camera + '&at=' + instant);
    await page.waitForFunction(() => typeof window.archiveMeasurement?.stop === 'function', null, { timeout: 10000 });
    await page.evaluate(seconds => new Promise(resolve => setTimeout(resolve, Math.max(0, seconds * 1000 - performance.now()))), seconds);
    const stats = await page.evaluate(() => window.archiveMeasurement.stop());
    const completedResponseBytes = (await Promise.all(bodyStatistics)).reduce((sum, bytes) => sum + bytes, 0);
    const result = stats.presented > 1 && stats.mediaSeconds > 0;
    const effectiveRate = stats.mediaSeconds / (stats.elapsedMs / 1000);
    console.log(JSON.stringify({ result: result ? 'PASS' : 'FAIL', model: values.model ?? null, sampleSeconds: seconds,
      requestedRate: rate, ...stats, effectiveRate, windowsRequested: windows, sessionRequests, rollingOffers,
      completedResponseBytes, httpFailures: failures }, null, 2));
    return result ? 0 : 2;
  } finally {
    await browser.close();
  }
}

measure().then(code => { process.exitCode = code; }, error => {
  // Browser errors can contain URLs and camera IDs. Print only an error class.
  console.error('Archive measurement failed (' + error.name + ').');
  process.exitCode = 1;
});

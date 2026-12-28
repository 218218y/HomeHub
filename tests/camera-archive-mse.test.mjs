import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { archiveOutput } from '../apps/camera/archive-output.mts';
import { cameraPublicAssets } from '../apps/camera/camera-public-assets.mts';

const start = 1796040000;
const type = 'video/mp4; codecs="avc1.42c00a"';
const timingVideo = { endTick: 180000, timescale: 90000, lastDuration: 3600, firstTick: 0, largestGap: 0 };
const timingAudio = { endTick: 96000, timescale: 48000, lastDuration: 1024, firstTick: 0, largestGap: 0 };
const avType = 'video/mp4; codecs="avc1.42c00a,mp4a.40.2"';
const av = await Promise.all(
  ['red', 'lime', 'blue'].map(async colour => {
    const atoms = boxes(await readFile(new URL('fixtures/archive-av-' + colour + '.mp4', import.meta.url)));
    return {
      init: Buffer.concat(atoms.filter(([kind]) => ['ftyp', 'moov'].includes(kind)).map(([, box]) => box)),
      media: Buffer.concat(atoms.filter(([kind]) => ['moof', 'mdat'].includes(kind)).map(([, box]) => box)),
    };
  }),
);
assert.ok(av.every(chunk => chunk.init.equals(av[0].init)));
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

const init = Buffer.concat(
  boxes(fixture)
    .filter(([kind]) => ['ftyp', 'moov'].includes(kind))
    .map(([, box]) => box),
);
const fragments = boxes(fixture)
  .filter(([kind]) => ['moof', 'mdat'].includes(kind))
  .map(([, box]) => box);
const media = Buffer.concat(fragments);
// Reuse the existing independently decodable two-second fixture with exact
// successive decode times. No camera media or generated binary is needed.
const scanMedia = Buffer.concat(
  Array.from({ length: 16 }, (_, index) =>
    fragments.map((box, part) => {
      if (part % 2) return box;
      const moof = Buffer.from(box);
      const tfdt = moof.indexOf('tfdt');
      const mfhd = moof.indexOf('mfhd');
      assert.ok(tfdt > 0 && mfhd > 0);
      moof.writeBigUInt64BE(moof.readBigUInt64BE(tfdt + 8) + BigInt(index * 2 * 12800), tfdt + 8);
      moof.writeUInt32BE(index * 2 + part / 2 + 1, mfhd + 8);
      return moof;
    }),
  ).flat(),
);

function frame(kind, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(5);
  header.write(kind);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

// A plain page in place of the React one: the player only says what to show, and is told what was pressed.
const markup =
  '<div id="screen"><video muted playsinline hidden></video><div class="archive-placeholder">בחרו הקלטה</div></div>' +
  '<div id="controls" hidden><button class="recording-play">נגן</button><div class="recording-speed-menu">' +
  [0.5, 1, 4, 16].map(rate => '<button value="' + rate + '">' + rate + '×</button>').join('') +
  '</div></div><p id="status"></p><button id="recover" hidden></button>';
const bootstrap = String.raw`
import { recordingPlayer } from '/recording-player.js';
const element = selector => document.querySelector(selector);
function show(view) {
  if ('message' in view) element('#status').textContent = view.message;
  if ('controls' in view) element('#controls').hidden = !view.controls;
  if ('placeholder' in view) element('.archive-placeholder').hidden = !view.placeholder;
  if ('recovery' in view) {
    element('#recover').hidden = !view.recovery;
    element('#recover').textContent = view.recovery ?? '';
  }
}
window.homehubArchiveDiagnostics = true;
window.decisions = [];
document.querySelector('video').addEventListener('homehub-archive-measurement', event => window.decisions.push(event.detail));
window.ends = [];
window.positions = [];
window.player = recordingPlayer({
  screen: element('#screen'), show,
  // This server answers every scenario at an address of its own, over HTTP.
  fetcher: (url, options) => fetch(url, options),
  onPosition: value => window.positions.push(value),
  onSeek: value => { window.seekedTo = value; },
  firstFrameDeadlineMs: location.search === '?startup-test' ? 1500 : 18000,
  onReadStalled: value => { window.stalledAt = value; return false; },
  onEnded: result => { window.boundary = result; window.ends.push(result.verifiedEnd ?? result.nextCandidate); return false; },
});
const { togglePlayback, recover, chooseSpeed } = window.player.controls;
element('.recording-play').addEventListener('click', togglePlayback);
element('#recover').addEventListener('click', recover);
for (const option of document.querySelectorAll('.recording-speed-menu button'))
  option.addEventListener('click', () => chooseSpeed(Number(option.value)));
`;

test(
  'Edge independently identifies 50 sought fixture pictures and three decoded audio signals',
  { timeout: 25000 },
  async t => {
    const asset = await readFile(new URL('fixtures/archive-frame-id-chirps.mp4', import.meta.url));
    const sha256 = createHash('sha256').update(asset).digest('hex');
    assert.equal(sha256, '172409ca2aa9723372bf34ba308fdc5287e1570caa08a73122bdd0b4c51ad2c3');
    const worklet = `
    class MeasureAudio extends AudioWorkletProcessor {
      last = -Infinity;
      process(inputs) {
        const pcm = inputs[0]?.[0];
        if (pcm) for (let i = 0; i < pcm.length; i++) {
          const seconds = (currentFrame + i) / sampleRate;
          if (Math.abs(pcm[i]) > 0.04 && seconds - this.last > 0.18) {
            this.last = seconds;
            this.port.postMessage(seconds);
          }
        }
        return true;
      }
    }
    registerProcessor('measure-audio', MeasureAudio);
  `;
    const server = createServer((req, res) => {
      if (req.url === '/measurement.mp4') res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(asset);
      else if (req.url === '/pulse-worklet.js') res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(worklet);
      else res.writeHead(200, { 'Content-Type': 'text/html' }).end('<video playsinline></video>');
    });
    server.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    let lastPhase = 'load Playwright';
    let completed = false;
    const browserErrors = [];
    t.after(() => {
      if (!completed)
        t.diagnostic(`Last fixture phase: ${lastPhase}; browser errors: ${JSON.stringify(browserErrors)}`);
    });
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    lastPhase = 'launch browser';
    const browser = await chromium.launch({
      executablePath: process.env.BROWSER_PATH,
      args: ['--autoplay-policy=no-user-gesture-required'],
    });
    t.after(() => browser.close());
    lastPhase = 'create page';
    const page = await browser.newPage();
    page.on('console', message => {
      const text = message.text();
      if (text.startsWith('fixture-measurement: ')) lastPhase = text;
    });
    page.on('pageerror', error => browserErrors.push(error.message));
    lastPhase = 'navigate';
    await page.goto('http://127.0.0.1:' + server.address().port);
    const avc = asset.indexOf('avcC');
    assert.ok(avc > 0);
    const codec = 'avc1.' + asset.subarray(avc + 5, avc + 8).toString('hex');
    const evidence = await page.evaluate(async codec => {
      // One budget for the complete measurement, not a new timeout per frame.
      // Every asynchronous operation (including AudioContext and compositor
      // waits) participates; report the precise phase rather than only a runner
      // timeout. This does not change the fixture or acceptance assertions.
      const bounded = AbortSignal.timeout(17000);
      const video = document.querySelector('video');
      const source = new MediaSource();
      const objectURL = URL.createObjectURL(source);
      let sound;
      async function phase(name, operation) {
        const state = () =>
          `time=${video.currentTime}, ready=${video.readyState}, seeking=${video.seeking}, audio=${sound?.state ?? 'none'}`;
        console.debug(`fixture-measurement: ${name} (${state()})`);
        let abort;
        const timeout = new Promise((_, reject) => {
          abort = () => reject(bounded.reason);
          bounded.addEventListener('abort', abort, { once: true });
          if (bounded.aborted) abort();
        });
        try {
          return await Promise.race([
            Promise.resolve().then(() => {
              bounded.throwIfAborted();
              return operation();
            }),
            timeout,
          ]);
        } catch (error) {
          throw new Error(`${name}: ${error?.message ?? error} (${state()})`, { cause: error });
        } finally {
          bounded.removeEventListener('abort', abort);
        }
      }
      // Register before starting the action and remove on failure/cancellation.
      async function eventDuring(target, name, action) {
        let listener;
        let abort;
        const event = new Promise((resolve, reject) => {
          listener = resolve;
          abort = () => reject(bounded.reason);
          target.addEventListener(name, listener, { once: true });
          bounded.addEventListener('abort', abort, { once: true });
          if (bounded.aborted) abort();
        });
        try {
          await Promise.all([event, Promise.resolve().then(action)]);
        } finally {
          target.removeEventListener(name, listener);
          bounded.removeEventListener('abort', abort);
        }
      }
      try {
        await phase('open media source', () =>
          eventDuring(source, 'sourceopen', () => {
            video.src = objectURL;
          }),
        );
        const buffer = source.addSourceBuffer('video/mp4; codecs="' + codec + ',mp4a.40.2"');
        const bytes = await phase('fetch fixture', async () => {
          const response = await fetch('/measurement.mp4', { signal: bounded });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.arrayBuffer();
        });
        await phase('append fixture', () => eventDuring(buffer, 'updateend', () => buffer.appendBuffer(bytes)));
        source.endOfStream();
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 64;
        const pixels = canvas.getContext('2d', { willReadFrequently: true });
        const pulseContextTimes = [];
        sound = new AudioContext();
        await phase('load audio worklet', () => sound.audioWorklet.addModule('/pulse-worklet.js'));
        const graph = new AudioWorkletNode(sound, 'measure-audio');
        // The worklet recognizes the decoded signal and produces silence at the endpoint.
        sound.createMediaElementSource(video).connect(graph).connect(sound.destination);
        graph.port.onmessage = event => pulseContextTimes.push(event.data);
        await phase('resume audio', () => sound.resume());
        function pictureId() {
          pixels.drawImage(video, 0, 0, 96, 64);
          const line = pixels.getImageData(0, 25, 96, 1).data;
          let id = 0;
          for (let bit = 0; bit < 8; bit++) if (line[(bit * 12 + 6) * 4] > 128) id |= 1 << bit;
          return id;
        }
        await phase('play audio and video to end', () => eventDuring(video, 'ended', () => video.play()));
        await phase('receive decoded audio messages', () => new Promise(resolve => setTimeout(resolve, 25)));
        await phase('close audio', () => sound.close());
        const frames = [];
        for (let index = 0; index < 50; index++) {
          // Midpoint of the frame after the AAC primer that shifts this fMP4
          // video track by 1024 / 48000 seconds.
          const target = (index + 0.5) / 25 + 1024 / 48000;
          await phase(`seek picture ${index + 1}/50`, () =>
            eventDuring(video, 'seeked', () => {
              video.currentTime = target;
            }),
          );
          // A seeked event can precede the compositor update by one paint.
          await phase(
            `paint picture ${index + 1}/50`,
            () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          );
          frames.push(pictureId());
        }
        return {
          frames,
          pulseSpacingMs: pulseContextTimes
            .slice(1)
            .map((time, index) => Math.round((time - pulseContextTimes[index]) * 1000)),
        };
      } finally {
        // Do not let a stuck AudioContext extend the measurement's deadline.
        // Closing the page/browser is the final owner of outstanding resources.
        if (sound && sound.state !== 'closed') void sound.close().catch(() => {});
        video.pause();
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(objectURL);
      }
    }, codec);
    assert.deepEqual(
      evidence.frames,
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    assert.deepEqual(evidence.pulseSpacingMs, [700, 700]);
    completed = true;
  },
);

test(
  'Camera archive decodes rolling fMP4 and stops stitching at failed boundary checks',
  { timeout: 105000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const requests = [];
    const offsets = [];
    const lateRequested = Promise.withResolvers();
    const lateResponse = Promise.withResolvers();
    const progressiveTerminal = Promise.withResolvers();
    const scanTerminal = Promise.withResolvers();
    const fillHoles = new Map(
      ['transient-gap', 'transient-gap-paused', 'transient-gap-hidden'].map(mode => [mode, Promise.withResolvers()]),
    );
    const stalledFills = new Map(
      ['decoder-stall-filled', 'decoder-stall-paused'].map(mode => [mode, Promise.withResolvers()]),
    );
    const server = createServer(async (req, res) => {
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      if (pathname === '/prefix-progress/' + start) {
        const output = archiveOutput(res, {}, true, false);
        output.format(type + '\t0');
        await output.media(init);
        for (let index = 0; index < 3; index++) {
          await delay(700);
          if (res.destroyed) return;
          await output.media(scanMedia.subarray(index * media.length, (index + 1) * media.length));
        }
        output.report({ start, firstMs: 0, lastMs: 5960, maxGapMs: 40, speed: 1, reason: 'finished' });
        output.end();
        return;
      }
      const match =
        /^\/(join|legacy|tail|offset|init|late|next-error|missing-terminal|adjusted|provisional-truncated|provisional-audio-short|slow-scan|scan-client|scan-offset|scan-start-4|scan-start-16|scan-native|scan-finish|progressive|complete-gap|no-report|frame-clock|frame-after-seek|frame-after-boundary|gap-resume|decoder-stall(?:-filled|-paused|-continuous|-exhausted)?|transient-gap(?:-paused|-hidden)?|trace-receipt|unnegotiated-receipt|oversize-receipt)\/(\d+)$/.exec(
          pathname,
        );
      if (match) {
        const [, mode, key] = match;
        const at = Number(key);
        requests.push([mode, at]);
        offsets.push([mode, new URL(req.url, 'http://127.0.0.1').searchParams.get('offset')]);
        if (mode === 'late' && at === start + 2) {
          lateRequested.resolve();
          await lateResponse.promise;
        }
        if (res.destroyed) return;
        if (mode === 'progressive') {
          const output = archiveOutput(res, {}, true, false);
          output.format(type + '\t0\tsource-clock-absolute', {
            planWindow: () =>
              at === start
                ? { reason: 'partial-candidate', next: { start: start + 2, duration: 2, provisional: true } }
                : { reason: 'last-indexed-clip' },
          });
          await output.media(init);
          await output.media(media);
          if (at !== start) await progressiveTerminal.promise;
          if (res.destroyed) return;
          output.report({
            start: at,
            firstMs: 0,
            lastMs: 1960,
            maxGapMs: 40,
            speed: 1,
            reason: 'finished',
            timing: {
              version: 1,
              indexedMs: 2000,
              ackMs: null,
              video: timingVideo,
              source: { absolute: true, videoGaps: 0, lateVideo: 0, audioDrops: 0, tailEstimated: true },
            },
          });
          output.end();
          return;
        }
        if (mode === 'join') {
          const { init, media } = av[(at - start) / 2];
          const output = archiveOutput(res, {}, true, false);
          output.format(avType, {
            planWindow: () =>
              at < start + 4
                ? { reason: 'partial-candidate', next: { start: at + 2, duration: 2, provisional: true } }
                : { reason: 'last-indexed-clip' },
          });
          await output.media(init);
          await output.media(media);
          output.report({
            start: at,
            firstMs: 0,
            lastMs: 1960,
            maxGapMs: 40,
            speed: 1,
            reason: 'finished',
            audioSeen: true,
            timing: {
              version: 1,
              compressedMs: 0,
              segmentShiftMs: 0,
              indexedMs: 2000,
              ackMs: 2000,
              video: timingVideo,
              audio: timingAudio,
            },
          });
          output.end();
          return;
        }
        if (mode.endsWith('-receipt')) {
          const output = archiveOutput(res, {}, true, false);
          output.format(type, { trace: mode === 'unnegotiated-receipt' ? undefined : { started: performance.now() } });
          await output.media(init);
          await output.media(media);
          output.report({
            start: at,
            firstMs: 0,
            lastMs: 1960,
            maxGapMs: 40,
            speed: 1,
            reason: 'finished',
            timing: { version: 1, indexedMs: 2000, ackMs: null, video: timingVideo },
            inputEvidence: { version: 1, videoPackets: 50, audioPackets: 0 },
            reserved: '0'.repeat(mode === 'oversize-receipt' ? 4096 : 1100),
          });
          output.end();
          return;
        }
        if (mode === 'gap-resume' || mode.startsWith('decoder-stall') || fillHoles.has(mode)) {
          const continuous = mode === 'decoder-stall-continuous' || mode === 'decoder-stall-exhausted';
          const output = archiveOutput(res, {}, true, false);
          output.format(
            continuous
              ? type
              : type +
                  (mode.startsWith('decoder-stall')
                    ? '\t0\tvalidated-media-trial\tnative-window\tsource-clock-absolute'
                    : '\t0\tsource-clock-absolute'),
          );
          await output.media(init);
          await output.media(Buffer.concat(fragments.slice(0, 2)));
          const nextMoof = Buffer.from(fragments[2]);
          const tfdt = nextMoof.indexOf('tfdt');
          assert.ok(tfdt > 0);
          const timescale = 12800; // archive-blue.mp4 H.264 track.
          if (!continuous) {
            nextMoof.writeBigUInt64BE(nextMoof.readBigUInt64BE(tfdt + 8) + BigInt(timescale), tfdt + 8);
          }
          await output.media(Buffer.concat([nextMoof, fragments[3]]));
          const fill = stalledFills.get(mode) ?? fillHoles.get(mode);
          if (fill) {
            await fill.promise;
            if (!res.destroyed) await output.media(Buffer.concat(fragments.slice(2, 4)));
          }
          output.end();
          return;
        }
        if (mode === 'scan-finish') {
          const output = archiveOutput(res, {}, true, false);
          output.format(type + '\t0\t' + (at + 32) + '\t16', {
            run: { clip: { start: at, duration: 16 }, clipEnd: at + 16, following: [], end: at + 32 },
          });
          await output.media(init);
          await output.media(media);
          // The last sampled keyframe precedes the end of the files.
          output.report({ start: at, firstMs: 0, lastMs: 24000, maxGapMs: 0, speed: 16, reason: 'finished' });
          output.end();
          return;
        }
        if (mode.startsWith('scan-')) {
          const output = archiveOutput(res, {}, true, false);
          output.format(mode === 'scan-native' ? type + '\t0\t' + (at + 160) + '\t4' : type, {
            clientRate: mode !== 'scan-native',
          });
          await output.media(init);
          await output.media(scanMedia);
          await scanTerminal.promise;
          if (!res.destroyed) output.end();
          return;
        }
        if (mode === 'slow-scan') {
          const output = archiveOutput(res, {}, true, false);
          output.format(type);
          await output.media(init);
          await output.media(Buffer.concat(fragments.slice(0, 2)));
          await delay(2600);
          if (!res.destroyed) await output.media(Buffer.concat(fragments.slice(2)));
          return;
        }
        if (mode === 'next-error' && at === start + 2) {
          res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"cameraUnavailable"}');
          return;
        }
        const offer =
          !['legacy', 'no-report', 'frame-clock', 'frame-after-seek', 'frame-after-boundary'].includes(mode) &&
          at < start + 4;
        const provisional = mode === 'provisional-truncated' || mode === 'provisional-audio-short';
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Camera-Video-Type': type,
          'X-Camera-Start-Offset': mode === 'offset' && at === start + 2 ? '1000' : '0',
          ...(offer ? { 'X-Camera-Next-Window': (provisional ? '2:' : '1:') + (at + 2) + ':2' } : {}),
        });
        const report = {
          start: at,
          firstMs: 0,
          lastMs: mode === 'tail' ? 1600 : 1960,
          maxGapMs: 40,
          speed: 1,
          reason: 'finished',
        };
        report.timing = {
          version: 1,
          compressedMs: 0,
          segmentShiftMs: 0,
          indexedMs: 2000,
          ackMs: 2000,
          video: timingVideo,
        };
        if (mode === 'provisional-audio-short' && at === start + 2) {
          report.audioSeen = true;
          report.timing.audio = { ...timingAudio, endTick: 48000 };
        }
        if (mode === 'complete-gap') report.timing.video = { ...timingVideo, largestGap: 540000 };
        if (mode === 'adjusted') report.timing = { version: 1, compressedMs: 160, segmentShiftMs: 0 };
        const initial =
          mode === 'init' && at === start + 2
            ? Buffer.concat([init, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101])])
            : init;
        // Put a header across writes, then coalesce media with the terminal frames.
        const packet = frame('M', initial);
        res.write(packet.subarray(0, 3));
        res.end(
          Buffer.concat([
            packet.subarray(3),
            frame('M', media),
            ...(mode === 'no-report' ? [] : [frame('A', Buffer.from(JSON.stringify(report)))]),
            ...(mode === 'missing-terminal' || (mode === 'provisional-truncated' && at === start + 2)
              ? []
              : [frame('X')]),
          ]),
        );
        return;
      }
      if (pathname === '/')
        return res
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end('<!doctype html>' + markup + '<script type="module" src="/fixture.js"></script>');
      if (pathname === '/fixture.js' || pathname === '/runtime.js')
        return res
          .writeHead(200, { 'Content-Type': 'text/javascript' })
          .end(pathname === '/fixture.js' ? bootstrap : "export const mount = '';");
      if (pathname === '/bounded-json.js')
        return res
          .writeHead(200, { 'Content-Type': 'text/javascript' })
          .end(await readFile(new URL('../shared/ui/bounded-json.js', import.meta.url)));
      if (cameraPublicAssets.includes(pathname.slice(1))) {
        return res
          .writeHead(200, { 'Content-Type': 'text/javascript' })
          .end(await readFile(new URL('../apps/camera/public' + pathname, import.meta.url)));
      }
      res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      lateResponse.resolve();
      progressiveTerminal.resolve();
      scanTerminal.resolve();
      for (const gate of [...fillHoles.values(), ...stalledFills.values()]) gate.resolve();
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + server.address().port;

    async function open(mode) {
      const page = await browser.newPage();
      await page.goto(origin);
      await page.waitForFunction(() => window.player);
      await page.evaluate(
        ({ mode, start, type }) => {
          if (!MediaSource.isTypeSupported(type)) throw new Error('Chromium needs H.264 fMP4 support');
          const slowScan = mode === 'slow-scan';
          const initialRate =
            slowScan || mode === 'scan-start-4' || mode === 'scan-native'
              ? 4
              : mode === 'scan-start-16' || mode === 'scan-finish'
                ? 16
                : 1;
          if (initialRate !== 1)
            document.querySelector('.recording-speed-menu button[value="' + initialRate + '"]').click();
          if (mode === 'frame-clock') {
            const video = document.querySelector('video');
            const callback = video.requestVideoFrameCallback.bind(video);
            video.requestVideoFrameCallback = fn =>
              callback((now, frame) => {
                if (frame.mediaTime <= 0.5) fn(now, frame);
              });
          }
          if (mode === 'frame-after-seek' || mode === 'frame-after-boundary') {
            const video = document.querySelector('video');
            const register = video.requestVideoFrameCallback.bind(video);
            let scheduled;
            video.requestVideoFrameCallback = fn => {
              scheduled = fn;
              return register((now, frame) => {
                if (mode === 'frame-after-boundary') fn(now, { ...frame, mediaTime: frame.mediaTime + 1 });
                else if (!window.withholdFrames) {
                  fn(now, frame);
                  if (frame.mediaTime >= 1.8) {
                    window.withholdFrames = true;
                    const oldCallback = scheduled;
                    video.addEventListener('seeked', () => oldCallback(performance.now(), { mediaTime: 1.96 }), {
                      once: true,
                    });
                    window.seekAccepted = Array.from({ length: 100 }, (_, index) =>
                      window.player.seekBuffered(start + (index % 2 ? 0.25 : 1.05)),
                    ).every(Boolean);
                  }
                }
              });
            };
          }
          if (mode.startsWith('decoder-stall')) {
            const video = document.querySelector('video');
            const callback = video.requestVideoFrameCallback.bind(video);
            const clock = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
            const exhausted = mode === 'decoder-stall-exhausted';
            const contiguous = exhausted || mode === 'decoder-stall-continuous';
            const automatic = mode === 'decoder-stall-filled' || contiguous;
            let dispatched = false;
            let landed = false;
            let unusableFirstFrame = mode === 'decoder-stall-paused';
            window.recoverySeeks = [];
            video.requestVideoFrameCallback = fn =>
              callback((now, frame) => {
                if (dispatched) {
                  if (landed) fn(now, frame);
                  return;
                }
                const previous = window.player.presentedInstant;
                fn(contiguous ? now - 2200 : now, unusableFirstFrame ? { ...frame, mediaTime: NaN } : frame);
                unusableFirstFrame = false;
                // A compositor callback can arrive during setup or a seek, when
                // the player deliberately ignores it. Freeze only a frame the
                // player accepted, with the intended real MSE ranges already present.
                if (
                  window.player.presentedInstant === previous ||
                  video.paused ||
                  video.seeking ||
                  video.buffered.length !== (contiguous ? 1 : 2)
                )
                  return;
                dispatched = true;
                window.decoderStallArmed = true;
                // Simulate a playback clock that reached the next range without
                // presenting another video frame.
                Object.defineProperty(video, 'currentTime', {
                  configurable: true,
                  get: () => (contiguous ? 0.8 : 2.35),
                  set(value) {
                    if (!automatic) return;
                    window.recoverySeeks.push(value);
                    delete video.currentTime;
                    delete video.readyState;
                    landed = !exhausted;
                    if (exhausted) video.play = () => Promise.resolve();
                    clock.set.call(video, value);
                  },
                });
                Object.defineProperty(video, 'readyState', {
                  configurable: true,
                  get: () => (contiguous ? HTMLMediaElement.HAVE_FUTURE_DATA : HTMLMediaElement.HAVE_CURRENT_DATA),
                });
              });
          }
          window.player.play(
            {
              start,
              duration:
                mode === 'scan-native'
                  ? 160
                  : mode === 'scan-finish'
                    ? 16
                    : mode.startsWith('scan-')
                      ? 60
                      : slowScan
                        ? 4
                        : mode === 'gap-resume' || mode.startsWith('decoder-stall') || mode.startsWith('transient-gap')
                          ? 3
                          : 2,
            },
            '/' + mode + '/' + start + '?continuous=1',
            mode === 'scan-offset' ? 1.234999895 : 0,
          );
        },
        { mode, start, type: mode === 'join' ? avType : type },
      );
      if (mode.startsWith('decoder-stall')) {
        await page.waitForFunction(() => window.decoderStallArmed, null, { timeout: 4500 });
      }
      return page;
    }

    await t.test('decoder recovery stops after one attempt if no next picture is observed', async () => {
      const page = await open('decoder-stall-exhausted');
      try {
        await page.waitForFunction(
          () => window.decisions.some(event => event.reason === 'decoder-recovery-stopped'),
          null,
          { timeout: 6500 },
        );
        await page.locator('video').evaluate(video => {
          video.dispatchEvent(new Event('canplay'));
          video.dispatchEvent(new Event('canplay'));
        });
        const state = await page.evaluate(() => ({
          seeks: window.recoverySeeks.length,
          recovered: window.decisions.some(event => event.reason === 'decoder-recovered'),
          paused: document.querySelector('video').paused,
        }));
        assert.deepEqual(state, { seeks: 1, recovered: false, paused: true });
        await page.getByRole('button', { name: 'נגן מהתמונה האחרונה' }).waitFor();
      } finally {
        await page.close();
      }
    });

    await t.test('three distinct A/V windows decode on one source and support backward seek', async () => {
      const page = await open('join');
      try {
        // Playback is already running, so sample before waiting for the whole source.
        await page.evaluate(() => {
          const video = document.querySelector('video');
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 1;
          const context = canvas.getContext('2d', { willReadFrequently: true });
          window.decodedColours = {};
          function presented(_now, info) {
            const segment = Math.floor(info.mediaTime / 2);
            if (info.mediaTime % 2 > 0.1 && !window.decodedColours[segment]) {
              context.drawImage(video, 0, 0, 1, 1);
              const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
              window.decodedColours[segment] = r > g && r > b ? 'red' : g > b ? 'lime' : 'blue';
            }
            video.requestVideoFrameCallback(presented);
          }
          video.requestVideoFrameCallback(presented);
        });
        await page.waitForFunction(
          () =>
            document.querySelector('video').buffered.length === 1 &&
            document.querySelector('video').buffered.end(0) >= 5.99,
        );
        const src = await page.locator('video').getAttribute('src');
        await page.waitForFunction(
          () => document.querySelector('video').webkitAudioDecodedByteCount > 0 && window.decodedColours[2],
        );
        assert.deepEqual(await page.evaluate(() => Object.values(window.decodedColours)), ['red', 'lime', 'blue']);
        assert.equal(await page.locator('video').getAttribute('src'), src);
        assert.equal(await page.evaluate(start => window.player.seekBuffered(start + 1.02), start), true);
        await page.waitForFunction(start => Math.abs(window.player.instant - start - 1.02) < 0.25, start);
        assert.deepEqual(
          requests.filter(([mode]) => mode === 'join').map(([, at]) => at),
          [start, start + 2, start + 4],
        );
      } finally {
        await page.close();
      }
    });

    for (const [mode, count] of [
      ['legacy', 1],
      ['tail', 1],
      ['offset', 2],
      ['init', 2],
      ['adjusted', 1],
      ['complete-gap', 1],
      ['provisional-truncated', 2],
      ['provisional-audio-short', 2],
    ]) {
      await t.test('preserves the existing fallback for ' + mode, async () => {
        const page = await open(mode);
        try {
          await page.waitForFunction(() => window.ends.length, null, { timeout: 8000 });
          assert.deepEqual(await page.evaluate(() => window.ends), [start + 2]);
          assert.equal(await page.locator('video').evaluate(video => video.duration), 2);
          assert.equal(requests.filter(([kind]) => kind === mode).length, count);
          if (mode === 'adjusted')
            assert.ok(await page.evaluate(() => window.decisions.some(event => event.reason === 'clock-adjusted')));
          if (mode.startsWith('provisional-')) {
            assert.deepEqual(
              await page.evaluate(() =>
                window.decisions.filter(event => event.stage === 'append').map(event => event.from),
              ),
              [0],
            );
            const expected = mode === 'provisional-truncated' ? 'probation-interrupted' : 'audio-coverage';
            assert.ok(await page.evaluate(reason => window.decisions.some(event => event.reason === reason), expected));
          }
        } finally {
          await page.close();
        }
      });
    }

    await t.test('an X packet without A does not authorize automatic continuation', async () => {
      const page = await open('no-report');
      try {
        await page.waitForFunction(() => window.boundary);
        assert.deepEqual(await page.evaluate(() => window.boundary), { unverified: true, nextCandidate: start + 2 });
      } finally {
        await page.close();
      }
    });

    await t.test('advancing the media clock without presenting tail frames cannot verify a boundary', async () => {
      const page = await open('frame-clock');
      try {
        await page.waitForFunction(() => document.querySelector('video').ended && window.boundary);
        assert.deepEqual(await page.evaluate(() => window.boundary), { unverified: true, nextCandidate: start + 2 });
      } finally {
        await page.close();
      }
    });

    await t.test('a framed diagnostic receipt uses its negotiated byte limit', async () => {
      const modes = ['trace-receipt', 'unnegotiated-receipt', 'oversize-receipt'];
      const pages = await Promise.all(modes.map(open));
      try {
        await Promise.all(
          pages.map(page => page.waitForFunction(() => window.decisions.some(item => item.stage === 'terminal'))),
        );
        const outcomes = await Promise.all(
          pages.map(page =>
            page.evaluate(() => ({
              terminal: window.decisions.find(item => item.stage === 'terminal').reason,
              packets: window.decisions.find(item => item.stage === 'input')?.evidence.videoPackets,
            })),
          ),
        );
        assert.deepEqual(outcomes, [
          { terminal: 'complete', packets: 50 },
          { terminal: 'interrupted', packets: undefined },
          { terminal: 'interrupted', packets: undefined },
        ]);
      } finally {
        await Promise.all(pages.map(page => page.close()));
      }
    });

    for (const mode of ['frame-after-seek', 'frame-after-boundary']) {
      await t.test(
        'only a frame from the current seek near the boundary can authorize continuation: ' + mode,
        async () => {
          const page = await open(mode);
          try {
            await page.waitForFunction(() => document.querySelector('video').ended && window.boundary);
            if (mode === 'frame-after-seek') assert.equal(await page.evaluate(() => window.seekAccepted), true);
            assert.deepEqual(await page.evaluate(() => window.boundary), {
              unverified: true,
              nextCandidate: start + 2,
            });
          } finally {
            await page.close();
          }
        },
      );
    }

    await t.test(
      'an absolute-clock successor appends and displays verified frames before its final receipt',
      async () => {
        const page = await open('progressive');
        try {
          await page.waitForFunction(() => document.querySelector('video').currentTime > 2.1);
          assert.equal(
            await page.evaluate(() => window.decisions.filter(event => event.stage === 'terminal').length),
            1,
          );
          assert.deepEqual(
            await page.evaluate(() =>
              window.decisions.filter(event => event.stage === 'append').map(event => event.from),
            ),
            [0, 2],
          );
        } finally {
          progressiveTerminal.resolve();
          await page.close();
        }
      },
    );

    await t.test('a verified gap stays visible until the viewer chooses to continue', async () => {
      const page = await open('gap-resume');
      try {
        const button = page.getByRole('button', { name: 'המשך אחרי הפער' });
        await page.waitForFunction(() => document.querySelector('video').buffered.length >= 2);
        await page.locator('video').evaluate(video => {
          // Edge on HLC7 stopped while its reported range still had 176ms.
          const stalledAt = video.buffered.end(0) - 0.176;
          Object.defineProperty(video, 'currentTime', { configurable: true, get: () => stalledAt });
          Object.defineProperty(video, 'readyState', {
            configurable: true,
            get: () => HTMLMediaElement.HAVE_CURRENT_DATA,
          });
          video.dispatchEvent(new Event('waiting'));
        });
        await button.waitFor({ timeout: 8000 });
        assert.ok(await page.locator('video').evaluate(video => video.currentTime < 1.1));
        const decision = await page.evaluate(() => window.decisions.find(event => event.stage === 'playback-state'));
        assert.equal(decision.reason, 'buffered-gap');
        assert.equal(decision.wantsPlay, true);
        assert.ok(decision.to > decision.from);
        await page.locator('video').evaluate(video => {
          Reflect.deleteProperty(video, 'currentTime');
          Reflect.deleteProperty(video, 'readyState');
        });
        await button.click();
        await page.waitForFunction(() => document.querySelector('video').currentTime > 2.1);
      } finally {
        await page.close();
      }
    });

    for (const mode of fillHoles.keys()) {
      await t.test(mode + ' resolves only when append fills the same range, without seeking', async () => {
        const page = await open(mode);
        try {
          const video = page.locator('video');
          await page.getByRole('button', { name: 'המשך אחרי הפער' }).waitFor({ timeout: 7000 });
          await video.evaluate(video => {
            window.seekEvents = 0;
            video.addEventListener('seeking', () => window.seekEvents++);
          });
          const paused = mode.endsWith('-paused');
          const hidden = mode.endsWith('-hidden');
          if (!paused && !hidden)
            await video.evaluate(video => {
              Object.defineProperty(video, 'readyState', {
                configurable: true,
                get: () => HTMLMediaElement.HAVE_CURRENT_DATA,
              });
            });
          if (paused)
            await page.evaluate(() => {
              window.player.intent = false;
            });
          if (hidden)
            await page.evaluate(() => {
              Object.defineProperty(document, 'hidden', { configurable: true, value: true });
              document.dispatchEvent(new Event('visibilitychange'));
            });
          fillHoles.get(mode).resolve();
          if (hidden) {
            await page.waitForFunction(() => document.querySelector('video').buffered.length === 1);
            assert.equal(
              await page.evaluate(() => window.decisions.some(event => event.reason === 'buffered-gap-filled')),
              false,
            );
            await page.evaluate(() => {
              delete document.hidden;
              document.dispatchEvent(new Event('visibilitychange'));
            });
          }
          await page.waitForFunction(
            () => window.decisions.some(event => event.reason === 'buffered-gap-filled'),
            null,
            { timeout: 7000 },
          );
          await video.evaluate(video => {
            delete video.readyState;
          });
          if (paused || hidden) assert.equal(await video.evaluate(el => el.paused), true);
          else await page.waitForFunction(() => document.querySelector('video').currentTime > 1.1);
          assert.equal(await page.evaluate(() => window.seekEvents), 0);
        } finally {
          fillHoles.get(mode).resolve();
          await page.close();
        }
      });
    }

    await t.test('a stall inside a buffered range offers an explicit skip without seeking automatically', async () => {
      const page = await open('decoder-stall');
      try {
        const video = page.locator('video');
        const recovery = page.getByRole('button', { name: 'דלג לטווח הבא' });
        await recovery.waitFor({ timeout: 8000 });
        assert.equal(await video.evaluate(el => el.currentTime), 2.35);
        assert.match(await page.locator('#status').textContent(), /הניגון נתקע/);
        const decision = await page.evaluate(() => window.decisions.find(event => event.stage === 'playback-state'));
        assert.equal(decision.reason, 'decoder-stall');
        assert.equal(decision.wantsPlay, true);
        await video.evaluate(el => {
          Reflect.deleteProperty(el, 'requestVideoFrameCallback');
          Reflect.deleteProperty(el, 'currentTime');
          Reflect.deleteProperty(el, 'readyState');
        });
        await recovery.click();
        await page.waitForFunction(() => document.querySelector('video').currentTime > 2.1);
        assert.equal(await page.evaluate(() => window.seekedTo), undefined);
      } finally {
        await page.close();
      }
    });

    for (const mode of ['decoder-stall-filled', 'decoder-stall-continuous']) {
      await t.test(mode + ' recovers once without a click and confirms a new displayed frame', async () => {
        const page = await open(mode);
        try {
          if (stalledFills.has(mode)) {
            await page.getByRole('button', { name: 'דלג לטווח הבא' }).waitFor({ timeout: 8000 });
            assert.ok((await page.evaluate(() => window.player.instant)) < start + 1);
            stalledFills.get(mode).resolve();
          }
          await page.waitForFunction(() => window.decisions.some(event => event.reason === 'decoder-recovered'), null, {
            timeout: 4500,
          });
          const result = await page.evaluate(() => ({
            seeks: window.recoverySeeks,
            external: window.seekedTo,
            recovered: window.decisions.find(event => event.reason === 'decoder-recovered'),
          }));
          assert.equal(result.seeks.length, 1);
          assert.ok(result.seeks[0] < 0.5);
          assert.ok(result.recovered.to > result.recovered.from);
          assert.equal(result.external, undefined);
        } finally {
          stalledFills.get(mode)?.resolve();
          await page.close();
        }
      });
    }

    await t.test('a paused decoder stall confirms a manual replay only while its range remains available', async () => {
      const page = await open('decoder-stall-paused');
      try {
        const video = page.locator('video');
        await page.getByRole('button', { name: 'דלג לטווח הבא' }).waitFor({ timeout: 8000 });
        await page.locator('.recording-play').click();
        await video.evaluate(el => {
          window.splitRanges = el.buffered;
          window.seekEvents = 0;
          el.addEventListener('seeking', () => window.seekEvents++);
        });
        stalledFills.get('decoder-stall-paused').resolve();
        await page.waitForFunction(() => document.querySelector('video').buffered.length === 1);
        const recovery = page.getByRole('button', { name: 'נגן מהתמונה האחרונה' });
        await recovery.waitFor({ timeout: 2000 });
        assert.equal(await video.evaluate(el => el.paused), true);
        assert.equal(await page.evaluate(() => window.seekEvents), 0);
        await video.evaluate(el => {
          Object.defineProperty(el, 'buffered', { configurable: true, get: () => window.splitRanges });
        });
        await recovery.click();
        await page.getByRole('button', { name: 'דלג לטווח הבא' }).waitFor();
        assert.equal(await page.evaluate(() => window.seekEvents), 0);
        await video.evaluate(el => {
          delete el.buffered;
          el.dispatchEvent(new Event('canplay'));
          delete el.requestVideoFrameCallback;
          delete el.currentTime;
          delete el.readyState;
          el.addEventListener(
            'seeked',
            () => {
              el.requestVideoFrameCallback((_now, frame) => {
                window.recoveredFrame = frame.mediaTime;
              });
            },
            { once: true },
          );
        });
        await recovery.click();
        await page.waitForFunction(() => window.seekEvents === 1 && window.recoveredFrame < 1);
        assert.equal(await page.evaluate(() => window.seekedTo), undefined);
      } finally {
        stalledFills.get('decoder-stall-paused').resolve();
        await page.close();
      }
    });

    for (const rate of [4, 16]) {
      await t.test('starts ' + rate + '× before the first window or terminal receipt is complete', async () => {
        const page = await open('scan-start-' + rate);
        try {
          await page.waitForFunction(
            rate => {
              const video = document.querySelector('video');
              return !video.paused && video.currentTime > 0.15 && video.playbackRate === rate;
            },
            rate,
            { timeout: 3500 },
          );
          assert.equal(await page.evaluate(() => window.player.reading), true);
          assert.equal(await page.evaluate(() => window.decisions.some(event => event.stage === 'terminal')), false);
          assert.equal(requests.filter(([mode]) => mode === 'scan-start-' + rate).length, 1);
        } finally {
          await page.close();
        }
      });
    }

    await t.test('full-rate client playback switches 1→4→16→1 on one open media source and honors pause', async () => {
      const page = await open('scan-client');
      try {
        await page.waitForFunction(() => {
          const video = document.querySelector('video');
          return !video.paused && video.currentTime > 0.15 && video.buffered.end(0) >= 31;
        });
        const evidence = await page.evaluate(() => {
          const video = document.querySelector('video');
          const src = video.src;
          const at = video.currentTime;
          const choose = rate => document.querySelector('.recording-speed-menu button[value="' + rate + '"]').click();
          const rates = [];
          const mute = [];
          for (const rate of [4, 16, 1]) {
            choose(rate);
            rates.push(video.playbackRate);
            mute.push(video.muted);
          }
          document.querySelector('.recording-play').click();
          choose(16);
          return {
            rates,
            mute,
            sameSource: video.src === src,
            paused: video.paused,
            intent: window.player.intent,
            unchangedTime: Math.abs(video.currentTime - at) < 0.15,
            reading: window.player.reading,
            seekedTo: window.seekedTo,
          };
        });
        assert.deepEqual(evidence.rates, [4, 16, 1]);
        assert.deepEqual(evidence.mute.slice(0, 2), [true, true]);
        assert.equal(evidence.sameSource, true);
        assert.equal(evidence.paused, true);
        assert.equal(evidence.intent, false);
        assert.equal(evidence.unchangedTime, true);
        assert.equal(evidence.reading, true);
        assert.equal(evidence.seekedTo, undefined);
        assert.equal(requests.filter(([mode]) => mode === 'scan-client').length, 1);
      } finally {
        await page.close();
      }
    });

    await t.test('media requests preserve the normalized millisecond seek offset', async () => {
      const page = await open('scan-offset');
      try {
        await page.waitForFunction(() => {
          const video = document.querySelector('video');
          return !video.paused && video.currentTime > 1.235;
        });
        assert.deepEqual(
          offsets.filter(([mode]) => mode === 'scan-offset'),
          [['scan-offset', '1235']],
        );
      } finally {
        await page.close();
      }
    });

    await t.test('a queued waiting event does not pause a healthy fast decoder', async () => {
      const page = await open('scan-client');
      try {
        await page.waitForFunction(() => {
          const video = document.querySelector('video');
          return !video.paused && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && video.buffered.end(0) >= 31;
        });
        await page.evaluate(() => document.querySelector('.recording-speed-menu button[value="4"]').click());
        await page.waitForFunction(() => {
          const video = document.querySelector('video');
          return !video.paused && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && video.playbackRate === 4;
        });
        const state = await page.evaluate(() => {
          const video = document.querySelector('video');
          video.dispatchEvent(new Event('waiting'));
          return {
            paused: video.paused,
            rate: video.playbackRate,
            status: document.querySelector('#status').textContent,
          };
        });
        assert.equal(state.paused, false);
        assert.equal(state.rate, 4);
        assert.doesNotMatch(state.status, /התרוקן/);
      } finally {
        await page.close();
      }
    });

    await t.test('a camera-compressed scan still requires a new read when the rate changes', async () => {
      const page = await open('scan-native');
      try {
        await page.waitForFunction(
          () => !document.querySelector('video').paused && document.querySelector('video').currentTime > 0.1,
        );
        await page.evaluate(() => document.querySelector('.recording-speed-menu button[value="16"]').click());
        assert.ok(await page.evaluate(() => window.seekedTo >= 1796040000));
        // The last picture stays in place while the camera opens the other rate.
        const held = await page.evaluate(() => {
          const frame = document.querySelector('.archive-held-frame');
          const pixel = frame?.getContext('2d').getImageData(frame.width / 2, frame.height / 2, 1, 1).data;
          return {
            painted: Boolean(pixel?.[3]),
            placeholder: document.querySelector('.archive-placeholder').hidden,
            controls: document.querySelector('#controls').hidden,
            spent: window.player.sessionSpent,
          };
        });
        assert.deepEqual(held, { painted: true, placeholder: true, controls: false, spent: true });
        await page.evaluate(() => window.player.prepareSeek());
        assert.equal(
          await page.locator('.archive-held-frame').count(),
          0,
          'another moment never shows the old picture',
        );
      } finally {
        await page.close();
      }
    });

    await t.test('a finished 16× scan continues at the end of its files instead of stopping', async () => {
      const page = await open('scan-finish');
      try {
        await page.waitForFunction(() => window.boundary);
        assert.deepEqual(await page.evaluate(() => window.boundary), { verifiedEnd: start + 32 });
        assert.equal(await page.evaluate(() => window.stalledAt), undefined);
      } finally {
        await page.close();
      }
    });

    await t.test('a slow full-media read reports an empty fast-playback buffer', async () => {
      const page = await open('slow-scan');
      try {
        await page
          .locator('#status')
          .getByText('מאגר הצפייה המהירה התרוקן.', { exact: false })
          .waitFor({ timeout: 8000 });
        assert.equal(await page.locator('video').evaluate(video => video.paused), true);
      } finally {
        await page.close();
      }
    });

    await t.test(
      'a next-window HTTP error preserves the first window and retries only at its verified successor',
      async () => {
        const page = await open('next-error');
        try {
          await page.waitForFunction(() => document.querySelector('video').ended);
          assert.deepEqual(await page.evaluate(() => window.ends), []);
          await page.locator('.recording-play').click();
          assert.equal(await page.evaluate(() => window.seekedTo), start + 2);
        } finally {
          await page.close();
        }
      },
    );

    await t.test('HTTP success without X does not commit or request the offered window', async () => {
      const page = await open('missing-terminal');
      try {
        await page.waitForFunction(() =>
          window.decisions.some(event => event.stage === 'terminal' && event.reason === 'interrupted'),
        );
        assert.deepEqual(
          requests.filter(([mode]) => mode === 'missing-terminal'),
          [['missing-terminal', start]],
        );
        // What arrived is played, and the read is offered again from its last picture.
        await page.waitForFunction(() => window.stalledAt !== undefined);
        const stalledAt = await page.evaluate(() => window.stalledAt);
        assert.ok(stalledAt >= start + 1.7 && stalledAt <= start + 2, String(stalledAt - start));
        assert.deepEqual(await page.evaluate(() => window.ends), []);
        await page.locator('.recording-play').click();
        assert.equal(await page.evaluate(() => window.seekedTo), stalledAt);
      } finally {
        await page.close();
      }
    });

    await t.test('a newer selection cancels the old continuation before it can append', async () => {
      const page = await open('late');
      try {
        await lateRequested.promise;
        await page.evaluate(
          start => window.player.play({ start: start + 10, duration: 2 }, '/legacy/' + (start + 10) + '?continuous=1'),
          start,
        );
        lateResponse.resolve();
        await page.waitForFunction(() => window.ends.length, null, { timeout: 8000 });
        assert.deepEqual(await page.evaluate(() => window.ends), [start + 12]);
      } finally {
        await page.close();
      }
    });
    await t.test('an unresponsive first read is bounded and retry uses the exact selected time', async () => {
      const page = await browser.newPage();
      const pending = Promise.withResolvers();
      try {
        await page.route('**/never/**', async route => {
          await pending.promise;
          await route.abort().catch(() => {});
        });
        await page.goto(origin + '?startup-test');
        await page.waitForFunction(() => window.player);
        await page.evaluate(
          start => window.player.play({ start, duration: 30 }, '/never/' + start + '?continuous=1', 11.125),
          start,
        );
        await page.waitForFunction(start => window.stalledAt === start + 11.125, start, { timeout: 5000 });
        await page.locator('#status').getByText('ההקלטה לא התקדמה.', { exact: false }).waitFor();
        await page.locator('.recording-play').click();
        assert.equal(await page.evaluate(() => window.seekedTo), start + 11.125);
      } finally {
        pending.resolve();
        await page.close();
      }
    });
    await t.test(
      'a verified prefix progressing toward a late seek is not mistaken for an idle connection',
      async () => {
        const page = await browser.newPage();
        try {
          await page.goto(origin + '?startup-test');
          await page.waitForFunction(() => window.player);
          await page.evaluate(start => {
            void window.player.play({ start, duration: 6 }, '/prefix-progress/' + start, 5);
          }, start);
          await page.waitForFunction(start => window.player.presentedInstant >= start + 5, start, { timeout: 7000 });
          assert.equal(await page.evaluate(() => window.stalledAt), undefined);
        } finally {
          await page.close();
        }
      },
    );
  },
);

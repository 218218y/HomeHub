const { existsSync } = require('node:fs');
const { parseArgs } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

async function idle(origin, timeoutMs = 12000) {
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      const response = await fetch(origin + '/health', { signal: AbortSignal.timeout(3000), redirect: 'error' });
      if (!response.ok) return false;
      const { device } = await response.json();
      if (device && ['processes', 'cameraLeases', 'sessions', 'archiveRequests'].every(key => device[key] === 0))
        return true;
    } catch {
      return false;
    }
    await delay(250);
  } while (performance.now() < deadline);
  return false;
}

async function measure() {
  const { browserContinuity, measureSourceReceipt, maxMeasurementWindows } =
    await import('./archive-qualification.mjs');
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: process.env.CAMERA_HUB_PORT || '38737' },
      'compare-port': { type: 'string' },
      channel: { type: 'string' },
      at: { type: 'string' },
      seconds: { type: 'string', default: '120' },
      speed: { type: 'string', default: '1' },
      model: { type: 'string' },
      latest: { type: 'boolean' },
      qualification: { type: 'boolean' },
      'clip-start': { type: 'boolean' },
      'native-rate-probe': { type: 'boolean' },
    },
  });
  const port = Number(values.port),
    channel = Number(values.channel),
    seconds = Number(values.seconds);
  const rate = Number(values.speed),
    compare = values['compare-port'] === undefined ? null : Number(values['compare-port']);
  let instant = Date.parse(values.at) / 1000;
  const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
  if (
    (values['clip-start'] && !values.latest) ||
    (values['native-rate-probe'] && (compare !== null || rate !== 1 || values.qualification)) ||
    !validPort(port) ||
    (compare !== null && (!validPort(compare) || compare === port)) ||
    !Number.isInteger(channel) ||
    channel < 1 ||
    !Number.isInteger(seconds) ||
    seconds < 5 ||
    seconds > 14400 ||
    ![0.5, 1, 4, 16].includes(rate) ||
    (values.latest
      ? values.at !== undefined || channel !== 1
      : !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(values.at ?? '') ||
        !Number.isInteger(instant) ||
        instant <= 0 ||
        instant > 0xffffffff) ||
    (values.model !== undefined && !/^[\w.-]{1,60}$/.test(values.model))
  ) {
    console.error(
      'Use --channel 1 --at 2026-11-24T10:12:30+02:00 (or --latest for channel 1) --seconds 120 --speed 1 [--port 38737] [--compare-port 40898] [--model model.code] [--qualification] [--clip-start] [--native-rate-probe]',
    );
    return 1;
  }

  const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
  const executablePath =
    process.env.BROWSER_PATH ||
    [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ].find(file => existsSync(file));
  let comparisonCamera;
  let allPassed = true;
  const ports = compare === null ? [port] : [port, compare];
  for (const [index, samplePort] of ports.entries()) {
    const origin = 'http://127.0.0.1:' + samplePort;
    const health = await fetch(origin + '/health/live', { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!health.ok || (await health.json()).service !== 'camera-hub') {
      console.error('Expected Camera Hub on the selected loopback port.');
      return 1;
    }

    if (compare !== null && !(await idle(origin))) throw new Error('The comparison server still owns a camera reader');
    const browser = await chromium.launch({ executablePath, headless: true });
    let report;
    try {
      const page = await browser.newPage({ extraHTTPHeaders: { 'X-Camera-Archive-Trace': '1' } });
      const preview =
        values.latest &&
        !Number.isSafeInteger(instant) &&
        page.waitForResponse(response => response.ok() && new URL(response.url()).pathname.endsWith('/archive'), {
          timeout: 50000,
        });
      if (preview) void preview.catch(() => {});
      // Reach the production recordings selector without opening a recording.
      await page.goto(origin + '/cameras/recordings/');
      const selector = page.locator('#review-camera input[type="checkbox"]');
      await selector.first().waitFor({ state: 'attached', timeout: 15000 });
      const camera = await selector.evaluateAll((inputs, channel) => inputs[channel - 1]?.value, channel);
      if (!/^[0-9a-f]{24}$/.test(camera ?? '')) {
        console.error('No archive-enabled camera at that position in the recordings selector.');
        return 1;
      }

      if (comparisonCamera && camera !== comparisonCamera)
        throw new Error('Selected cameras differ between the two servers');
      comparisonCamera = camera;

      if (preview) {
        const { clips } = await (await preview).json();
        const ordered = [...(clips ?? [])].sort((left, right) => left.start - right.start);
        let first,
          end,
          longest = 0;
        for (const clip of ordered) {
          if (end !== clip.start) first = clip.start;
          end = clip.start + clip.duration;
          if (end - first > longest) {
            longest = end - first;
            instant = first + (values['clip-start'] ? 0 : 1);
          }
        }
        if (!Number.isSafeInteger(instant) || longest < 2) throw new Error('No usable sample in the loaded catalogue');
      }

      if (values['native-rate-probe']) {
        await page.close();
        if (!(await idle(origin))) throw new Error('The server still owns the catalogue reader');
        const path = origin + '/api/devices/' + camera + '/archive';
        const catalogue = await fetch(path + '?at=' + instant, {
          signal: AbortSignal.timeout(50000),
          redirect: 'error',
        });
        if (!catalogue.ok) throw new Error('Catalogue read failed');
        const { match } = await catalogue.json();
        if (!match || !Number.isSafeInteger(match.start) || match.duration < 30)
          throw new Error('No exact clip long enough for the rate probe');
        const measured = await fetch(path + '/' + match.start + '?stream=1', {
          headers: { 'X-Camera-Archive-Rate-Probe': '1' },
          signal: AbortSignal.timeout(55000),
          redirect: 'error',
        });
        if (!measured.ok) throw new Error('Rate probe failed');
        const { result, samples } = await measured.json();
        const cleanedUp = await idle(origin);
        console.log(JSON.stringify({ result, samples, cleanup: cleanedUp ? 'IDLE' : 'UNVERIFIED' }, null, 2));
        return result === 'observed' && cleanedUp ? 0 : 2;
      }

      let windows = 0,
        sessionRequests = 0,
        rollingOffers = 0;
      const failures = {},
        offers = {},
        catalogues = {},
        timings = [];
      const reasons =
        /^(disabled|not-continuous|not-requested|scan|unframed|whole-file|invalid-end|predecessor-missing|predecessor-end|last-indexed-clip|one-second-gap|one-second-overlap|catalogue-gap|catalogue-overlap|partial-catalogue|partial-candidate|offered)$/;
      const bodyStatistics = [];
      const isWindow = request => {
        const url = new URL(request.url());
        return url.origin === origin && /\/archive\/\d+$/.test(url.pathname);
      };
      page.on('request', request => {
        if (isWindow(request)) windows++;
      });
      page.on('websocket', socket => {
        if (new URL(socket.url()).searchParams.get('mode') === 'archive') sessionRequests++;
      });
      page.on('response', response => {
        if (!isWindow(response.request())) return;
        if (!response.ok()) failures[response.status()] = (failures[response.status()] ?? 0) + 1;
        const headers = response.headers();
        if (headers['x-camera-next-window']) rollingOffers++;
        const value = headers['x-camera-archive-decision'];
        if (!value || value.length > 512) return;
        try {
          const record = JSON.parse(value);
          if (!reasons.test(record?.reason ?? '')) return;
          offers[record.reason] = (offers[record.reason] ?? 0) + 1;
          if (['complete', 'partial', 'stale'].includes(record.catalogue)) {
            catalogues[record.catalogue] = (catalogues[record.catalogue] ?? 0) + 1;
          }
          if (timings.length < 64)
            timings.push({
              reason: record.reason,
              declaredEnd: ['absent', 'valid', 'invalid'].includes(record.declaredEnd) ? record.declaredEnd : undefined,
              boundaryMs: Number.isSafeInteger(record.boundaryMs) ? record.boundaryMs : undefined,
              queuedMs: Number.isSafeInteger(record.queuedMs) ? record.queuedMs : undefined,
              formatMs: Number.isSafeInteger(record.formatMs) ? record.formatMs : undefined,
            });
        } catch {
          /* Never report unvalidated headers. */
        }
      });
      page.on('requestfinished', request => {
        if (isWindow(request))
          bodyStatistics.push(
            request.sizes().then(
              size => size.responseBodySize,
              () => null,
            ),
          );
      });

      await page.addInitScript(
        ({ requestedRate, maxMeasurementWindows }) => {
          window.homehubArchiveDiagnostics = true;
          const entered = performance.now();
          document.addEventListener(
            'DOMContentLoaded',
            () => {
              const video = document.querySelector('.archive-screen video');
              const rate = [...document.querySelectorAll('.recording-speed-menu button')].find(
                button => Number(button.value) === requestedRate,
              );
              if (!video || !rate || !video.requestVideoFrameCallback) return;
              rate.click();
              const values = (window.archiveMeasurement = {
                entered,
                firstFrameMs: null,
                presented: 0,
                largestFrameGapMs: 0,
                sources: 0,
                mediaSeconds: 0,
                mappedFrames: 0,
                droppedFrames: 0,
                waits: 0,
                waitMs: 0,
                waitingSince: null,
                boundaries: [],
                nativeBoundaries: [],
                restarts: [],
                decisions: {},
                mediaTimings: [],
                deliveredBytes: 0,
                unverifiedJumpSeconds: 0,
                inputEvidence: [],
                playbackEvents: [],
                playbackEventCount: 0,
              });
              const consumedByGeneration = new Map();
              const observedWindows = new Map();
              const displayedBorders = new Map();
              let windowEvidenceTruncated = false;
              let source,
                previous,
                lastFrame,
                lastPresentation,
                previousDrops = 0,
                callback,
                sourceSpeed,
                displayedWindow,
                windows = [];
              let nativeBorders = [],
                sourceOrigin,
                sourceTransition,
                lastSourcePosition,
                presentationEnd,
                activeFirst,
                activeLast,
                frameGaps = [];
              function recordPlaybackEvent(reason, state) {
                values.playbackEventCount++;
                if (values.playbackEvents.length === 128) values.playbackEvents.shift();
                values.playbackEvents.push({
                  reason,
                  wallMs: Math.round(performance.now() - entered),
                  mediaMs: Math.round(video.currentTime * 1000),
                  paused: video.paused,
                  seeking: video.seeking,
                  readyState: video.readyState,
                  ...state,
                });
              }
              for (const name of [
                'play',
                'playing',
                'pause',
                'waiting',
                'stalled',
                'ended',
                'seeking',
                'seeked',
                'abort',
                'error',
              ]) {
                video.addEventListener(name, () => recordPlaybackEvent(name));
              }
              video.addEventListener('homehub-archive-measurement', ({ detail }) => {
                let observedWindow;
                if (
                  detail.generation &&
                  Number.isSafeInteger(detail.measurementWindow) &&
                  detail.measurementWindow > 0
                ) {
                  const key = detail.generation + '/' + detail.measurementWindow;
                  observedWindow = observedWindows.get(key);
                  if (!observedWindow && observedWindows.size < maxMeasurementWindows) {
                    observedWindow = { window: observedWindows.size + 1 };
                    observedWindows.set(key, observedWindow);
                  } else if (!observedWindow) windowEvidenceTruncated = true;
                }
                if (detail.stage === 'source') {
                  presentationEnd = undefined;
                  windows = [];
                  nativeBorders = [];
                  sourceSpeed = detail.speed;
                  sourceOrigin = Number.isFinite(detail.sourceAt) ? detail.sourceAt : undefined;
                  if (
                    lastPresentation !== undefined &&
                    lastSourcePosition !== undefined &&
                    sourceOrigin !== undefined
                  ) {
                    sourceTransition = { wall: lastPresentation, position: lastSourcePosition };
                  }
                  displayedWindow = undefined;
                } else if (detail.stage === 'append') {
                  windows.push({ from: detail.from });
                } else if (detail.stage === 'native-borders') {
                  nativeBorders.push(...detail.borders);
                } else if (detail.stage === 'bytes') {
                  values.deliveredBytes += detail.bytes;
                } else if (detail.stage === 'consumed' && Number.isSafeInteger(detail.bytes) && detail.bytes >= 0) {
                  consumedByGeneration.set(detail.generation, detail.bytes);
                } else if (detail.stage === 'source-receipt' && observedWindow) {
                  const { receipt, start, end, offset, outcome } = detail;
                  observedWindow.sourceReceipt = { receipt, start, end, offset, outcome };
                } else if (detail.stage === 'input' && detail.evidence?.version === 1) {
                  const fields = [
                    'videoPackets',
                    'audioPackets',
                    'firstVideoOffsetMs',
                    'lastVideoOffsetMs',
                    'audioBeforeAnchor',
                    'audioOutsideClip',
                    'audioRelativeClock',
                    'audioStaging',
                    'audioNoTrack',
                    'audioInvalid',
                    'audioMuxCandidates',
                  ];
                  const input = Object.fromEntries(
                    fields.map(key => [
                      key,
                      Number.isSafeInteger(detail.evidence[key]) && detail.evidence[key] >= 0
                        ? detail.evidence[key]
                        : null,
                    ]),
                  );
                  if (values.inputEvidence.length < 64) values.inputEvidence.push(input);
                  if (observedWindow) observedWindow.input = input;
                } else if (detail.stage === 'terminal') {
                  if (!/^[a-z-]{1,40}$/.test(detail.reason)) return;
                  if (observedWindow) observedWindow.terminal = detail.reason;
                  const key = 'terminal:' + detail.reason;
                  values.decisions[key] = (values.decisions[key] ?? 0) + 1;
                } else if (detail.stage === 'producer-stop' && observedWindow) {
                  const { category, previousMs, observedMs } = detail.stop ?? {};
                  if (
                    [
                      'late-next-clip',
                      'next-clip-unproven',
                      'unattributed',
                      'parameter-change',
                      'codec-change',
                      'clock-backstep',
                      'unconfirmed-epoch',
                      'window-end',
                      'co-timed-budget',
                      'video-silence',
                      'window-deadline',
                      'bridge-disconnected',
                    ].includes(category) &&
                    [previousMs, observedMs].every(value => Number.isSafeInteger(value) && Math.abs(value) <= 1800000)
                  ) {
                    observedWindow.producerStop = { category, previousMs, observedMs };
                  }
                } else if (
                  detail.stage === 'presentation-end' &&
                  ['unverified', 'source-gap', 'verified-boundary', 'unknown'].includes(detail.reason)
                ) {
                  presentationEnd = { reason: detail.reason, at: performance.now() };
                } else if (detail.stage === 'playback-state') {
                  const { reason, wantsPlay, readyToPlay, streamFinished, from, to, denied, elapsedMs } = detail;
                  if (
                    [
                      'user-pause',
                      'buffered-gap',
                      'buffered-gap-filled',
                      'decoder-stall',
                      'decoder-recovery-start',
                      'decoder-recovered',
                      'decoder-recovery-stopped',
                      'scan-buffering',
                      'play-rejected',
                    ].includes(reason)
                  ) {
                    recordPlaybackEvent(reason, {
                      wantsPlay,
                      readyToPlay,
                      streamFinished,
                      ...(Number.isFinite(from) && { fromMediaMs: Math.round(from * 1000) }),
                      ...(Number.isFinite(to) && { toMediaMs: Math.round(to * 1000) }),
                      ...(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && elapsedMs <= 10000 && { elapsedMs }),
                      ...(typeof denied === 'boolean' && { denied }),
                    });
                  }
                } else if (detail.stage === 'timing') {
                  const { video, audio, indexedMs, ackMs, compressedMs, segmentShiftMs, source } = detail.timing;
                  const timing = {
                    videoEndMs: video ? (video.endTick * 1000) / video.timescale : null,
                    audioEndMs: audio ? (audio.endTick * 1000) / audio.timescale : null,
                    videoSamples: video?.samples ?? 0,
                    audioSamples: audio?.samples ?? 0,
                    indexedMs,
                    ackMs,
                    compressedMs,
                    segmentShiftMs,
                    videoFirstMs: video ? (video.firstTick * 1000) / video.timescale : null,
                    audioFirstMs: audio ? (audio.firstTick * 1000) / audio.timescale : null,
                    videoGapMs: video ? (video.largestGap * 1000) / video.timescale : null,
                    audioGapMs: audio ? (audio.largestGap * 1000) / audio.timescale : null,
                    ...(source && {
                      sourceClock: {
                        videoGaps: source.videoGaps,
                        lateVideo: source.lateVideo,
                        audioDrops: source.audioDrops,
                        absolute: source.absolute === true,
                        tailEstimated: source.tailEstimated === true,
                      },
                    }),
                  };
                  if (values.mediaTimings.length < 64) values.mediaTimings.push(timing);
                  if (observedWindow) observedWindow.timing = timing;
                } else if (/^[a-z-]{1,20}$/.test(detail.stage) && /^[a-z-]{1,40}$/.test(detail.reason)) {
                  const key = detail.stage + ':' + detail.reason;
                  values.decisions[key] = (values.decisions[key] ?? 0) + 1;
                }
              });
              video.addEventListener('seeking', () => {
                if (values.presented) values.presentationSeek = true;
                previous = lastFrame = presentationEnd = undefined;
              });
              function displayedBorder(at, gap) {
                const key = values.sources + '/' + Math.round(at * 1000);
                const previous = displayedBorders.get(key);
                if (previous !== undefined || displayedBorders.size < 2048)
                  displayedBorders.set(key, Math.max(previous ?? 0, gap));
                else windowEvidenceTruncated = true;
              }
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
              function presented(now, meta) {
                const current = video.srcObject ?? video.currentSrc;
                if (current !== source) {
                  source = current;
                  values.sources++;
                  previous = undefined;
                  previousDrops = 0;
                  displayedWindow = undefined;
                }
                const dropped = video.getVideoPlaybackQuality().droppedVideoFrames;
                values.droppedFrames += Math.max(0, dropped - previousDrops);
                previousDrops = dropped;
                const active = windows.findLast(window => window.from <= meta.mediaTime + 0.001);
                if (active && active !== displayedWindow) {
                  if (
                    displayedWindow &&
                    lastFrame !== undefined &&
                    previous < active.from &&
                    active.from <= meta.mediaTime
                  ) {
                    values.boundaries.push(now - lastFrame);
                    displayedBorder(active.from, now - lastFrame);
                  }
                  displayedWindow = active;
                }
                if (sourceSpeed !== undefined) {
                  if (sourceOrigin !== undefined) {
                    lastSourcePosition = sourceOrigin + meta.mediaTime * sourceSpeed;
                    if (sourceTransition) {
                      values.restarts.push({
                        frameGapMs: now - sourceTransition.wall,
                        sourceStepMs: Math.round((lastSourcePosition - sourceTransition.position) * 1000),
                      });
                      sourceTransition = undefined;
                    }
                  }
                  values.mappedFrames++;
                  if (previous !== undefined) {
                    const advance = Math.max(0, meta.mediaTime - previous) * sourceSpeed;
                    if (lastFrame !== undefined && advance > 0 && advance <= 0.3) {
                      const crossings = [];
                      nativeBorders = nativeBorders.filter(border => {
                        if (border > meta.mediaTime) return true;
                        if (border > previous) crossings.push(border);
                        return false;
                      });
                      if (crossings.length === 1) {
                        values.nativeBoundaries.push(now - lastFrame);
                        displayedBorder(crossings[0], now - lastFrame);
                      }
                    }
                    if (sourceSpeed === 1 && video.playbackRate <= 1 && advance > 0.3)
                      values.unverifiedJumpSeconds += advance;
                    else values.mediaSeconds += advance;
                  }
                }
                previous = meta.mediaTime;
                if (lastFrame !== undefined) {
                  const gap = now - lastFrame;
                  values.largestFrameGapMs = Math.max(values.largestFrameGapMs, gap);
                  if (frameGaps.length < 250000) frameGaps.push(gap);
                }
                lastFrame = lastPresentation = now;
                activeFirst ??= now;
                activeLast = now;
                values.firstFrameMs ??= now - entered;
                values.presented++;
                endWait(now);
                callback = video.requestVideoFrameCallback(presented);
              }
              values.stop = () => {
                video.cancelVideoFrameCallback(callback);
                const endedAt = performance.now();
                endWait(endedAt);
                const { entered, stop, waitingSince, ...statistics } = values;
                const terminalFrameGapMs = lastPresentation === undefined ? null : endedAt - lastPresentation;
                const terminalState =
                  presentationEnd?.reason ?? (video.ended ? 'unknown' : video.paused ? 'paused' : 'budget');
                const activeTerminalFrameGapMs =
                  lastPresentation === undefined
                    ? null
                    : (terminalState === 'verified-boundary' ? presentationEnd.at : endedAt) - lastPresentation;
                const presentationAtStop = {
                  mediaTime: video.currentTime,
                  paused: video.paused,
                  ended: video.ended,
                  readyState: video.readyState,
                  buffered: Array.from({ length: Math.min(video.buffered.length, 20) }, (_, index) => [
                    video.buffered.start(index),
                    video.buffered.end(index),
                  ]),
                };
                const n = frameGaps.length;
                frameGaps.sort((left, right) => left - right);
                return {
                  ...statistics,
                  elapsedMs: endedAt - entered,
                  terminalFrameGapMs,
                  activeTerminalFrameGapMs,
                  terminalState,
                  presentationSpanMs: activeFirst === undefined ? null : activeLast - activeFirst,
                  measuredFrameGapCount: n,
                  windowEvidence: [...observedWindows.values()],
                  windowEvidenceTruncated,
                  displayedBorderGaps: [...displayedBorders.values()],
                  frameGapPercentilesMs: {
                    p50: n ? frameGaps[Math.ceil(n * 0.5) - 1] : null,
                    p95: n ? frameGaps[Math.ceil(n * 0.95) - 1] : null,
                    max: n ? statistics.largestFrameGapMs : null,
                  },
                  consumedMediaBytes: consumedByGeneration.size
                    ? Array.from(consumedByGeneration.values()).reduce((a, b) => a + b, 0)
                    : null,
                  presentationAtStop,
                  longestWithoutNewFrameMs:
                    terminalFrameGapMs === null ? null : Math.max(terminalFrameGapMs, statistics.largestFrameGapMs),
                };
              };
              callback = video.requestVideoFrameCallback(presented);
            },
            { once: true },
          );
        },
        { requestedRate: rate, maxMeasurementWindows },
      );

      await page.goto(origin + '/cameras/recordings/?camera=' + camera + '&at=' + instant);
      await page.waitForFunction(() => typeof window.archiveMeasurement?.stop === 'function', null, { timeout: 10000 });
      await page.evaluate(
        seconds => new Promise(resolve => setTimeout(resolve, Math.max(0, seconds * 1000 - performance.now()))),
        seconds,
      );
      const stats = await page.evaluate(() => window.archiveMeasurement.stop());
      for (const window of stats.windowEvidence) {
        if (!window.sourceReceipt) continue;
        window.assessment = measureSourceReceipt(window.sourceReceipt);
        delete window.sourceReceipt;
      }
      const completedSizes = (await Promise.all(bodyStatistics)).filter(Number.isFinite);
      const completedResponseBytes = completedSizes.length
        ? completedSizes.reduce((sum, bytes) => sum + bytes, 0)
        : null;
      const result = stats.presented > 1;
      allPassed &&= result;
      const effectiveRate = stats.mappedFrames > 1 ? stats.mediaSeconds / (stats.elapsedMs / 1000) : null;
      const rateBetweenPresentedFrames =
        stats.mappedFrames > 1 && stats.presentationSpanMs > 0
          ? stats.mediaSeconds / (stats.presentationSpanMs / 1000)
          : null;
      const { boundaries, nativeBoundaries, restarts, displayedBorderGaps, ...presentation } = stats;
      const freeze = boundaries.sort((left, right) => left - right);
      const nativeFreeze = nativeBoundaries.sort((left, right) => left - right);
      const restartFreeze = restarts.map(item => item.frameGapMs).sort((left, right) => left - right);
      const allFreeze = displayedBorderGaps.sort((left, right) => left - right);
      const percentile = (measurements, p) =>
        measurements.length ? measurements[Math.ceil(measurements.length * p) - 1] : null;
      report = {
        run: index === 0 ? 'primary' : 'comparison',
        result: result ? 'SMOKE_PASS' : 'SMOKE_FAIL',
        model: values.model ?? null,
        sampleSeconds: seconds,
        requestedRate: rate,
        ...presentation,
        effectiveRate,
        rateBetweenPresentedFrames,
        windowsRequested: windows,
        sessionRequests,
        rollingOffers,
        displayedJoins: freeze.length,
        boundaryFreezeMs: { p50: percentile(freeze, 0.5), p95: percentile(freeze, 0.95), max: percentile(freeze, 1) },
        displayedRestarts: restarts.length,
        restartFreezeMs: {
          p50: percentile(restartFreeze, 0.5),
          p95: percentile(restartFreeze, 0.95),
          p99: percentile(restartFreeze, 0.99),
          max: percentile(restartFreeze, 1),
        },
        restarts,
        displayedNativeBorders: nativeFreeze.length,
        nativeBoundaryFreezeMs: { p95: percentile(nativeFreeze, 0.95), max: percentile(nativeFreeze, 1) },
        displayedBoundaries: allFreeze.length,
        displayFreezeMs: { p95: percentile(allFreeze, 0.95), max: percentile(allFreeze, 1) },
        serverDecisions: offers,
        catalogues,
        timings,
        completedResponseBytes,
        httpFailures: failures,
      };
    } finally {
      await browser.close();
    }
    const cleanedUp = await idle(origin);
    const qualification = values.qualification
      ? rate === 1
        ? browserContinuity(report, cleanedUp)
        : { result: 'BLOCKED', reason: 'native-scan-evidence-required' }
      : { result: 'NOT RUN' };
    console.log(JSON.stringify({ ...report, qualification, cleanup: cleanedUp ? 'IDLE' : 'UNVERIFIED' }, null, 2));
    if (values.qualification && qualification.result !== 'PASS') allPassed = false;
    if (!cleanedUp) return 1;
  }
  return allPassed ? 0 : 2;
}

measure().then(
  code => {
    process.exitCode = code;
  },
  error => {
    // Browser errors can contain URLs and camera IDs. Print only an error class.
    console.error('Archive measurement failed (' + error.name + ').');
    process.exitCode = 1;
  },
);

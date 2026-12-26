import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import {
  nextRecording,
  openRecordingSession,
  openReviewLease,
  recordingMedia,
  sourceAssessment,
  sourceCompletion,
  sourceRecoverySecond,
} from './recording-source.mts';
import { assessGeneration, classifyGeneration } from './archive-playback.mts';
import { loopbackMedia } from './loopback-media.mts';

function frame(kind, text) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(5);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

async function read(bytes, result = { inputBytes: 0 }) {
  const output = [];
  const split = (async function* () {
    for (let i = 0; i < bytes.length; i += 2) yield bytes.subarray(i, i + 2);
  })();
  for await (const chunk of recordingMedia(split, result)) output.push(chunk);
  return Buffer.concat(output).toString();
}

test('native archive preserves media bytes across split headers and records terminal', async () => {
  const stats = { inputBytes: 0 };
  assert.equal(
    await read(
      Buffer.concat([
        frame('M', 'init'),
        frame('M', 'fragment'),
        frame('A', '{"reason":"continuation"}'),
        frame('X', '1750000000'),
      ]),
      stats,
    ),
    'initfragment',
  );
  assert.deepEqual(stats, {
    inputBytes: 12,
    receipt: { reason: 'continuation' },
    terminal: 'complete',
    next: 1750000000,
  });
});

test('native archive rejects EOF without a producer terminal or with bytes after it', async () => {
  await assert.rejects(read(frame('M', 'init')), /incomplete/);
  const failure = { inputBytes: 0 };
  await assert.rejects(read(Buffer.concat([frame('M', 'init'), frame('E', 'clipIncomplete')]), failure), /incomplete/);
  assert.equal(failure.terminal, 'producer-error');
  assert.equal(failure.producerError, 'clipIncomplete');
  await assert.rejects(read(Buffer.concat([frame('M', 'init'), frame('X', ''), frame('M', 'stale')])), /incomplete/);
  await assert.rejects(read(Buffer.concat([frame('M', 'init'), frame('X', '4294967296')])), /incomplete/);
});

test('native media loopback rejects other origins, ranges and second consumers', async () => {
  let connections = 0;
  const relay = await loopbackMedia({
    type: 'video/x-matroska',
    signal: new AbortController().signal,
    async write(sink) {
      connections++;
      sink.end('123');
    },
  });
  try {
    assert.equal((await fetch(relay.url + 'extra')).status, 404);
    assert.equal((await fetch(relay.url, { headers: { Origin: 'https://example.org' } })).status, 404);
    assert.equal((await fetch(relay.url, { headers: { Range: 'bytes=1-' } })).status, 404);
    assert.equal(await (await fetch(relay.url)).text(), '123');
    assert.equal((await fetch(relay.url)).status, 404);
    assert.equal(connections, 1);
  } finally {
    relay.close();
  }
});

test('review lease setup deadline ends at headers and only explicit cancellation closes an idle lease', async () => {
  const closed = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === '/waiting-for-headers') return;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.flushHeaders();
    res.once('close', closed.resolve);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const controller = new AbortController();
  try {
    const lease = await openReviewLease(origin + '/lease', controller.signal, 250);
    lease.resume();
    await wait(300);
    assert.equal(lease.destroyed, false);
    controller.abort();
    await closed.promise;
    await assert.rejects(
      openReviewLease(origin + '/waiting-for-headers', AbortSignal.timeout(1000), 100),
      /did not open/,
    );
  } finally {
    controller.abort();
    server.close();
    server.closeAllConnections();
  }
});

function completeReceipt(change = {}) {
  return { start: 1750000000, firstMs: 10, lastMs: 59970, videoMs: 59800, speed: 1, reason: 'finished', ...change };
}

function withAudio(change = {}) {
  const video = { timescale: 90000, firstTick: 0, endTick: 5382000, samples: 1495, lastDuration: 3600, largestGap: 0 };
  const audio = {
    timescale: 8000,
    firstTick: 0,
    endTick: 478400,
    samples: 1495,
    lastDuration: 480,
    largestGap: 0,
    durationTicks: 478400,
  };
  return completeReceipt({
    audioSeen: true,
    audioMs: 59800,
    timing: { version: 1, video, audio, source: { absolute: true, videoGaps: 0, lateVideo: 0, audioDrops: 0 } },
    inputEvidence: {
      version: 1,
      videoPackets: 1495,
      audioPackets: 1495,
      audioBeforeAnchor: 0,
      audioOutsideClip: 0,
      audioRelativeClock: 0,
      audioStaging: 0,
      audioNoTrack: 0,
      audioInvalid: 0,
      audioMuxCandidates: 1495,
    },
    audioAccounting: {
      rate: 8000,
      inputPackets: 1495,
      inputSamples: 478400,
      writtenPackets: 1495,
      writtenSamples: 478400,
      beforeOriginSamples: 0,
      invalidClockSamples: 0,
      overlapDroppedPackets: 0,
      overlapDroppedSamples: 0,
      overlapTicks: 0,
      quantizedShiftTicks: 0,
      gapTicks: 0,
      encodeFailureSamples: 0,
    },
    ...change,
  });
}

const sampleWindow = { start: 1750000000, end: 1750000060, offset: 0, next: 1750000060 };

test('producer terminal alone cannot qualify or authorize a continued window', async () => {
  const noReceipt = { inputBytes: 0 };
  await read(Buffer.concat([frame('M', 'init'), frame('X', '')]), noReceipt);
  assert.equal(sourceCompletion(noReceipt, sampleWindow), 'missing-receipt');
  assert.equal(nextRecording(noReceipt, sampleWindow), null);
  const short = { ...noReceipt, receipt: completeReceipt({ lastMs: 5900, videoMs: 5800 }) };
  assert.equal(sourceCompletion(short, sampleWindow), 'partial-coverage');
  assert.equal(nextRecording(short, sampleWindow), null);
  assert.equal(
    sourceCompletion({ ...noReceipt, receipt: completeReceipt({ videoMs: 1000 }) }, sampleWindow),
    'partial-coverage',
  );
  assert.equal(nextRecording({ ...noReceipt, receipt: completeReceipt() }, sampleWindow), null);
  const complete = { ...noReceipt, receipt: withAudio() };
  assert.equal(sourceCompletion(complete, sampleWindow), 'source-complete');
  assert.equal(nextRecording(complete, sampleWindow), sampleWindow.end * 1000);
  assert.equal(
    nextRecording(
      { ...complete, next: sampleWindow.end + 1, receipt: withAudio({ reason: 'continuation' }) },
      sampleWindow,
    ),
    null,
  );
  assert.equal(nextRecording(complete, { ...sampleWindow, next: null }), null);
  assert.equal(nextRecording({ ...complete, streamError: 'data-after-terminal' }, sampleWindow), null);
  const boundary = { category: 'unattributed', previousMs: 59970, observedMs: 60003 };
  assert.equal(
    sourceCompletion({ ...complete, receipt: completeReceipt({ nativeStop: boundary }) }, sampleWindow),
    'source-complete',
  );
  assert.equal(
    sourceCompletion(
      { ...complete, receipt: completeReceipt({ nativeStop: { ...boundary, observedMs: 59000 } }) },
      sampleWindow,
    ),
    'unexpected-source-boundary',
  );
});

test('malformed, oversized, duplicate terminal and truncated frames retain distinct reasons', async () => {
  for (const [frames, expected] of [
    [[frame('A', '{')], 'invalid-receipt'],
    [[frame('A', ' '.repeat(4097))], 'oversized-frame'],
    [[frame('M', 'abc'), frame('X', ''), frame('X', '')], 'data-after-terminal'],
    [[frame('M', 'abc').subarray(0, -1)], 'truncated-frame'],
  ]) {
    const result = { inputBytes: 0 };
    await assert.rejects(read(Buffer.concat(frames), result), /incomplete/);
    assert.equal(result.streamError, expected);
  }
});

test('a complete video receipt cannot authorize another native window when observed audio is missing', () => {
  const outcome = {
    terminal: 'complete',
    next: null,
    receipt: completeReceipt({
      audioSeen: true,
      audioMs: null,
      timing: { audio: null, source: { videoGaps: 0, lateVideo: 0, audioDrops: 216 } },
    }),
  };
  const result = sourceAssessment(outcome, sampleWindow);
  assert.equal(result.status, 'source-complete');
  assert.equal(nextRecording(outcome, sampleWindow), null);
  assert.equal(result.audio.status, 'missing');
  const verifiedAudio = withAudio().timing;
  const drops = {
    ...outcome,
    receipt: withAudio({ timing: { ...verifiedAudio, source: { ...verifiedAudio.source, audioDrops: 3 } } }),
  };
  assert.equal(sourceAssessment(drops, sampleWindow).audio.status, 'degraded');
  assert.equal(nextRecording(drops, sampleWindow), null);
});

test('a single 40 ms audio packet cannot verify a minute of sound from matching endpoints', () => {
  const video = { timescale: 90000, firstTick: 0, endTick: 5382000, samples: 1495, lastDuration: 3600, largestGap: 0 };
  const audio = { timescale: 8000, firstTick: 0, endTick: 478400, samples: 1, lastDuration: 320, largestGap: 0 };
  const outcome = {
    terminal: 'complete',
    next: null,
    receipt: completeReceipt({
      audioSeen: true,
      audioMs: 40,
      timing: { video, audio, source: { videoGaps: 0, lateVideo: 0, audioDrops: 0 } },
      inputEvidence: {
        version: 1,
        videoPackets: 1495,
        audioPackets: 1495,
        audioBeforeAnchor: 0,
        audioOutsideClip: 0,
        audioRelativeClock: 0,
        audioStaging: 0,
        audioNoTrack: 1494,
        audioInvalid: 0,
        audioMuxCandidates: 1,
      },
    }),
  };
  assert.equal(sourceAssessment(outcome, sampleWindow).status, 'source-complete');
  assert.equal(sourceAssessment(outcome, sampleWindow).audio.reason, 'unusable-source-audio-packets');
  assert.equal(nextRecording(outcome, sampleWindow), null);
});

test('many small gaps cannot qualify a sparse but internally consistent audio track', () => {
  const reference = withAudio();
  const audio = { ...reference.timing.audio, samples: 600, largestGap: 480, lastDuration: 320, durationTicks: 192000 };
  const receipt = withAudio({
    audioMs: 24000,
    timing: { ...reference.timing, audio },
    inputEvidence: { ...reference.inputEvidence, audioPackets: 600, audioMuxCandidates: 600 },
    audioAccounting: {
      ...reference.audioAccounting,
      inputPackets: 600,
      writtenPackets: 600,
      inputSamples: 192000,
      writtenSamples: 192000,
      gapTicks: 286400,
    },
  });
  const outcome = { terminal: 'complete', next: null, receipt };
  const result = sourceAssessment(outcome, sampleWindow);
  assert.equal(result.status, 'source-complete');
  assert.equal(result.audio.status, 'degraded');
  assert.equal(result.audio.internalGapMs, 35800);
  assert.equal(nextRecording(outcome, sampleWindow), null);
});

test('variable audio durations and defensible preroll and staging conserve packets and sample durations', () => {
  const reference = withAudio();
  const audio = { ...reference.timing.audio, largestGap: 320, durationTicks: 478080 };
  const account = { ...reference.audioAccounting, inputSamples: 478080, writtenSamples: 478080, gapTicks: 320 };
  const input = {
    ...reference.inputEvidence,
    audioPackets: 1498,
    audioStaging: 6,
    audioBeforeAnchor: 2,
    audioBeforeAnchorClocked: 2,
    audioBeforeAnchorLastEndMs: 10,
    audioOutsideClip: 1,
    audioOutsideWindow: 1,
  };
  const receipt = withAudio({
    audioMs: 59760,
    timing: { ...reference.timing, audio },
    audioAccounting: account,
    inputEvidence: input,
  });
  const outcome = (changes = {}) => ({ terminal: 'complete', next: null, receipt: { ...receipt, ...changes } });
  assert.deepEqual(sourceAssessment(outcome(), sampleWindow).audio, {
    status: 'mux-timing-verified',
    gapMs: 40,
    onsetDeltaMs: 0,
    tailDeltaMs: 0,
    sourceDrops: 0,
    packetCount: 1495,
    coveredMs: 59760,
    internalGapMs: 40,
  });
  assert.equal(nextRecording(outcome(), sampleWindow), sampleWindow.end * 1000);

  for (const change of [
    { audioMs: 40 },
    { audioAccounting: { ...account, writtenSamples: 320 } },
    { audioAccounting: { ...account, gapTicks: 0 } },
    { audioAccounting: { ...account, writtenPackets: 1 } },
    { audioAccounting: { ...account, inputSamples: account.inputSamples + 160 } },
    { audioAccounting: { ...account, quantizedShiftTicks: account.inputPackets * 8 + 1 } },
    { timing: { ...reference.timing, audio: { ...audio, samples: 1 } } },
    { timing: { ...reference.timing, audio: { ...audio, largestGap: 0 } } },
    { inputEvidence: { ...input, audioPackets: input.audioPackets + 1 } },
    { audioStageDrops: null },
  ]) {
    assert.equal(sourceAssessment(outcome(change), sampleWindow).audio.reason, 'inconsistent-audio-accounting');
    assert.equal(nextRecording(outcome(change), sampleWindow), null);
  }
  for (const change of [
    { audioBeforeAnchorLastEndMs: 11 },
    { audioBeforeAnchorClocked: 1 },
    { audioOutsideWindow: 0 },
    { audioOutsideWindow: 2 },
  ]) {
    const unverified = outcome({ inputEvidence: { ...input, ...change } });
    assert.equal(sourceAssessment(unverified, sampleWindow).audio.reason, 'unverified-audio-window-routing');
    assert.equal(nextRecording(unverified, sampleWindow), null);
  }
  for (const change of [
    { inputEvidence: undefined },
    { audioAccounting: undefined },
    { inputEvidence: { ...input, audioPackets: 0x100000000 } },
    { timing: { ...reference.timing, audio: { ...audio, durationTicks: undefined } } },
    { timing: { ...receipt.timing, source: { ...reference.timing.source, absolute: false } } },
    { timing: { ...receipt.timing, version: 2 } },
  ]) {
    assert.equal(sourceAssessment(outcome(change), sampleWindow).audio.reason, 'source-audio-accounting-unavailable');
    assert.equal(nextRecording(outcome(change), sampleWindow), null);
  }
  const stageLoss = outcome({
    audioStageDrops: { overflowPackets: 1, overflowSamples: 320, unconfirmedPackets: 0, unconfirmedSamples: 0 },
  });
  assert.equal(sourceAssessment(stageLoss, sampleWindow).audio.status, 'degraded');
  assert.equal(nextRecording(stageLoss, sampleWindow), null);
});

test('absence of observed audio is distinct from an intentional scan mute', () => {
  const outcome = { terminal: 'complete', next: null, receipt: completeReceipt({ audioSeen: false }) };
  assert.equal(sourceAssessment(outcome, sampleWindow).audio.reason, 'audio-presence-unverified');
  assert.equal(nextRecording(outcome, sampleWindow), null);
});

test('epoch overlap counts once on the source timeline and cannot conceal interior holes', () => {
  const coverage = {
    version: 1,
    sourceStartMs: 10,
    sourceEndMs: 60000,
    sourceUniqueMs: 59990,
    sourceLargestGapMs: 0,
    presentationStartMs: 10,
    presentationEndMs: 62000,
    presentationMs: 61990,
    repeatedSourceMs: 2000,
    intervals: 1,
    overflow: false,
  };
  const timing = {
    source: { absolute: true, lateVideo: 0 },
    video: { timescale: 90000, firstTick: 0, endTick: 61990 * 90, lastDuration: 2700, samples: 1240, largestGap: 0 },
  };
  const receipt = completeReceipt({
    videoMs: 61990,
    epochs: [{ sourceMs: 21000, presentationMs: 23000 }],
    videoCoverage: coverage,
    timing,
  });
  const assess = changes =>
    sourceAssessment({ terminal: 'complete', next: null, receipt: { ...receipt, ...changes } }, sampleWindow);
  const complete = assess();
  assert.equal(complete.status, 'source-complete');
  assert.equal(complete.videoCoverage.repeatedSourceMs, 2000);
  const hole = assess({
    videoCoverage: {
      ...coverage,
      sourceUniqueMs: 57990,
      sourceLargestGapMs: 2000,
      repeatedSourceMs: 4000,
      intervals: 2,
    },
  });
  assert.equal(hole.reason, 'source-interior-gaps');
  assert.equal(hole.internalSourceGapMs, 2000);
  assert.equal(
    assess({ videoMs: 59990, videoCoverage: { ...coverage, presentationMs: 59990, repeatedSourceMs: 0 } }).reason,
    'presentation-interior-gaps',
  );
  assert.equal(assess({ timing: { ...timing, video: null } }).reason, 'unverified-source-intervals');
  assert.equal(assess({ videoCoverage: undefined }).reason, 'unverified-source-intervals');
});

test('a bounded scan is sampled playback and cannot authorize continuation', () => {
  const scan = {
    version: 1,
    requestedSpeed: 4,
    pacing: 'source-gop',
    audio: 'muted',
    firstSourceMs: 10,
    lastSourceMs: 59970,
    skippedSourceMs: 20000,
    spans: [
      { sourceMs: 10, presentationMs: 10 },
      { sourceMs: 45000, presentationMs: 25000 },
    ],
    stop: 'verified-window-boundary',
    observedMs: 62000,
  };
  const window = { ...sampleWindow, scan: 4 };
  const result = { terminal: 'complete', next: null, receipt: completeReceipt({ speed: 4, scan }) };
  assert.equal(sourceCompletion(result, window), 'source-scan-ended');
  assert.equal(nextRecording(result, window), null);
  assert.equal(
    sourceCompletion({ ...result, receipt: { ...result.receipt, scan: { ...scan, skippedSourceMs: 1 } } }, window),
    'invalid-coverage',
  );
  assert.equal(
    sourceCompletion({ ...result, receipt: { ...result.receipt, scan: { ...scan, observedMs: 59000 } } }, window),
    'invalid-coverage',
  );
});

test('a scan map preserves each already skipped interval across later GOPs', () => {
  const spans = [
    { sourceMs: 10, presentationMs: 10 },
    { sourceMs: 35000, presentationMs: 15000 },
    { sourceMs: 45000, presentationMs: 25000 },
    { sourceMs: 55000, presentationMs: 30000 },
  ];
  const window = { ...sampleWindow, scan: 4 };
  const outcome = points => ({
    terminal: 'complete',
    next: null,
    receipt: completeReceipt({
      speed: 4,
      scan: {
        version: 1,
        requestedSpeed: 4,
        pacing: 'source-gop',
        audio: 'muted',
        firstSourceMs: 10,
        lastSourceMs: 59970,
        skippedSourceMs: 25000,
        spans: points,
        stop: 'verified-window-boundary',
        observedMs: 62000,
      },
    }),
  });
  assert.equal(sourceCompletion(outcome(spans), window), 'source-scan-ended');
  // The middle span restores 5s of skipped time while retaining the same final skip count.
  const backwards = [
    spans[0],
    spans[1],
    { sourceMs: 45000, presentationMs: 30000 },
    { sourceMs: 56000, presentationMs: 31000 },
  ];
  assert.equal(sourceCompletion(outcome(backwards), window), 'invalid-coverage');
});

test('renderer budget, truncated reads, and verified draining have distinct outcomes', () => {
  const renderer = { endedBy: 'player-ended', picturesDisplayed: 32 };
  const delivery = { source: 'source-complete', outputFinished: true };
  assert.equal(classifyGeneration(delivery, renderer, 0, false), 'source-and-player-ended');
  assert.equal(classifyGeneration(delivery, { ...renderer, endedBy: 'budget' }, 0, false), 'budget-exhausted');
  assert.equal(classifyGeneration({ ...delivery, source: 'truncated' }, renderer, 0, false), 'truncated');
  assert.equal(classifyGeneration({ ...delivery, source: 'producer-error' }, renderer, 1, false), 'producer-error');
  assert.equal(classifyGeneration({ ...delivery, outputFinished: false }, renderer, 0, false), 'remux-failure');
  assert.equal(classifyGeneration(delivery, renderer, 0, true), 'cancelled');
});

test('renderer EOF with one picture and no audio fails; clean counters leave rendered identity unknown', () => {
  const assessment = sourceAssessment({ terminal: 'complete', next: null, receipt: withAudio() }, sampleWindow);
  const delivery = { source: assessment.status, outputFinished: true, remuxExit: 0, assessment };
  const renderer = { endedBy: 'player-ended', picturesDisplayed: 1, picturesLost: 1199, audioBuffersPlayed: 0 };
  const status = classifyGeneration(delivery, renderer, 0, false);
  assert.equal(status, 'source-and-player-ended');
  const failed = assessGeneration(delivery, renderer, status);
  assert.equal(failed.renderer.tail, 'unknown');
  assert.equal(failed.qualification.result, 'FAIL');
  assert.deepEqual(failed.qualification.reasons, [
    'renderer-reported-substantial-picture-loss',
    'renderer-reported-no-audio-played',
  ]);
  const observed = assessGeneration(
    delivery,
    { ...renderer, picturesDisplayed: 1200, picturesLost: 0, audioBuffersPlayed: 1500 },
    status,
  );
  assert.equal(observed.qualification.result, 'BLOCKED');
  assert.equal(observed.renderer.tail, 'unknown');
});

test('continuation reuses one lease and refuses a stale successor before opening media', async () => {
  const stable = 'device-' + 'a'.repeat(24);
  const id = 'b'.repeat(24);
  const first = sampleWindow.start;
  const next = sampleWindow.end;
  let owner,
    requests = 0,
    leases = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/cameras') return res.end(JSON.stringify({ cameras: [{ id, layoutId: stable }] }));
    assert.ok(url.pathname.startsWith('/api/devices/' + id + '/'));
    if (url.pathname.endsWith('/session')) {
      leases++;
      owner = url.searchParams.get('view');
      res.writeHead(200).flushHeaders();
      return;
    }
    assert.equal(url.searchParams.get('view'), owner);
    if (url.pathname.endsWith('/archive')) {
      const start = Number(url.searchParams.get('at'));
      return res.end(
        JSON.stringify({ catalogStatus: start === first ? 'complete' : 'stale', match: { start, duration: 60 } }),
      );
    }
    requests++;
    res.writeHead(200, { 'X-Camera-Video-Type': 'video/mp4', 'X-Camera-Next-Window': '1:' + next + ':60' });
    res.end(Buffer.concat([frame('M', 'init'), frame('A', JSON.stringify(withAudio())), frame('X', '')]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const controller = new AbortController();
  let session;
  try {
    session = await openRecordingSession({ port: server.address().port, camera: stable, signal: controller.signal });
    const recording = await session.open(first * 1000);
    for await (const _ of recording.media) {
      /* consume */
    }
    await assert.rejects(session.open(next * 1000), /still active/);
    recording.close();
    assert.equal(nextRecording(recording.outcome, recording.window), next * 1000);
    await assert.rejects(session.open(next * 1000, { continuing: true }), /no verified catalogue/);
    assert.equal(requests, 1);
    assert.equal(leases, 1);
  } finally {
    controller.abort();
    await session?.close();
    server.close();
    server.closeAllConnections();
  }
  assert.equal(session.leaseEnded, 'cancelled');
});

test('recovery offers only an absolute, bounded source time from the current stream receipt', () => {
  const receipt = completeReceipt({
    lastMs: 58494,
    reason: 'clipIncomplete',
    epochs: [{ sourceMs: 19000, presentationMs: 21000 }],
  });
  const outcome = {
    terminal: 'producer-error',
    producerError: 'clipIncomplete',
    streamError: 'producer-error',
    inputBytes: 4000,
    receipt,
  };
  const context = { window: sampleWindow, outcome, timing: { sourceClockAbsolute: true } };
  assert.equal(sourceRecoverySecond(context), sampleWindow.start + 58);
  assert.equal(sourceRecoverySecond({ ...context, timing: {} }), undefined);
  assert.equal(sourceRecoverySecond({ ...context, outcome: { ...outcome, receipt: null } }), undefined);
  for (const change of [
    { start: sampleWindow.start + 60 },
    { lastMs: 60001 },
    { speed: 4 },
    { epochs: [{ sourceMs: 5400, presentationMs: 5200 }] },
    { reason: 'finished' },
  ]) {
    assert.equal(
      sourceRecoverySecond({ ...context, outcome: { ...outcome, receipt: { ...receipt, ...change } } }),
      undefined,
    );
  }
  assert.equal(sourceRecoverySecond({ ...context, window: { ...sampleWindow, offset: 20000 } }), undefined);
  assert.equal(
    sourceRecoverySecond({ ...context, outcome: { ...outcome, streamError: 'truncated-frame' } }),
    undefined,
  );
});

test('browser handoff waits briefly for a conflicting reader and keeps the same owner', async () => {
  const id = 'a'.repeat(24),
    seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/cameras') return res.end(JSON.stringify({ cameras: [{ id }] }));
    seen.push(url.searchParams.get('view'));
    if (seen.length === 1) return res.writeHead(409).end();
    res.writeHead(200).flushHeaders();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const controller = new AbortController();
  let session;
  try {
    session = await openRecordingSession({
      port: server.address().port,
      channel: 1,
      signal: controller.signal,
      browserHandoff: true,
    });
    assert.equal(seen.length, 2);
    assert.match(seen[0], /^[a-f0-9-]{36}$/);
    assert.equal(seen[0], seen[1]);
  } finally {
    controller.abort();
    await session?.close();
    server.close();
    server.closeAllConnections();
  }
});

test(
  'cancelling a native consumer aborts a blocked media read without killing the shared lease',
  { timeout: 5000 },
  async () => {
    const id = 'a'.repeat(24),
      first = sampleWindow.start;
    const disconnected = Promise.withResolvers();
    let reads = 0,
      leases = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/cameras') return res.end(JSON.stringify({ cameras: [{ id }] }));
      if (url.pathname.endsWith('/session')) {
        leases++;
        return res.writeHead(200).flushHeaders();
      }
      if (url.pathname.endsWith('/archive'))
        return res.end(JSON.stringify({ catalogStatus: 'complete', match: { start: first, duration: 60 } }));
      res.writeHead(200, { 'X-Camera-Video-Type': 'video/mp4' });
      if (++reads === 1) {
        res.once('close', disconnected.resolve);
        res.write(frame('M', 'init'));
      } else res.end(Buffer.concat([frame('M', 'next'), frame('X', '')]));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const lifetime = new AbortController(),
      consumer = new AbortController();
    let session;
    try {
      session = await openRecordingSession({ port: server.address().port, channel: 1, signal: lifetime.signal });
      const archive = await session.open(first * 1000, { signal: consumer.signal });
      const media = archive.media[Symbol.asyncIterator]();
      assert.equal((await media.next()).value.toString(), 'init');
      const blocked = media.next();
      const rejection = assert.rejects(blocked, { name: 'AbortError' });
      consumer.abort();
      await rejection;
      await disconnected.promise;
      assert.equal(session.signal.aborted, false);
      archive.close();
      const successor = await session.open(first * 1000);
      const chunks = [];
      for await (const chunk of successor.media) chunks.push(chunk);
      successor.close();
      assert.equal(Buffer.concat(chunks).toString(), 'next');
      assert.equal(leases, 1);
      assert.equal(reads, 2);
    } finally {
      lifetime.abort();
      await session?.close();
      server.closeAllConnections();
      server.close();
    }
  },
);

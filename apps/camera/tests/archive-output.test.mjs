import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, get } from 'node:http';
import test from 'node:test';
import { archiveOutput, archiveRun, planArchiveWindow } from '../archive-output.mjs';

test('archive response preserves timing headers and framed playback receipts', async () => {
  const chunks = [];
  const response = Object.assign(new EventEmitter(), {
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    flushHeaders() {},
    cork() {},
    uncork() {},
    write(bytes, finish) {
      chunks.push(bytes);
      finish?.();
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  });
  const output = archiveOutput(response, { 'Cache-Control': 'no-store' }, true, true);
  output.format('video/mp4; codecs="avc1.42E01E"\t182\t120\t4', { run: { clipEnd: 100, end: 120 } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['Content-Type'], 'application/octet-stream');
  assert.equal(response.headers['X-Camera-Start-Offset'], '182');
  assert.equal(response.headers['X-Camera-Run-End'], '120');
  assert.equal(response.headers['X-Camera-Media-Speed'], '4');
  await output.media(Buffer.from([1, 2, 3]));
  output.report({ frames: 16 });
  output.end(null, 119, true);
  const bytes = Buffer.concat(chunks);
  const packets = [];
  for (let offset = 0; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset + 1);
    packets.push([String.fromCharCode(bytes[offset]), bytes.subarray(offset + 5, offset + 5 + size)]);
    offset += 5 + size;
  }
  assert.deepEqual(packets, [
    ['M', Buffer.from([1, 2, 3])],
    ['A', Buffer.from('{"frames":16}')],
    ['D', Buffer.alloc(0)],
    ['X', Buffer.from('119')],
  ]);
  assert.equal(response.writableEnded, true);
});

test('client-rate capability is advertised only for ordinary framed uncompressed media', () => {
  for (const [line, framed, clientRate, expected] of [
    ['video/mp4', true, true, 'client'],
    ['video/mp4', false, true, undefined],
    ['video/mp4', true, false, undefined],
    ['video/mp4\t0\t120\t4', true, true, undefined],
    ['video/mp4\t0\t120\tscan-four', true, true, undefined],
  ]) {
    const response = {
      headersSent: false,
      writeHead(_status, headers) {
        this.headers = headers;
      },
      flushHeaders() {},
    };
    archiveOutput(response, {}, framed, false).format(line, { clientRate });
    assert.equal(response.headers['X-Camera-Rate-Mode'], expected);
  }
});

test('framed archive output continues when uncork already drained a large packet', async t => {
  const sizes = [300, 32023, 70000, 1000, 15000, 18000];
  const server = createServer({ highWaterMark: 1024 }, async (_request, response) => {
    try {
      const output = archiveOutput(response, {}, true, false);
      output.format('video/mp4');
      for (const size of sizes) {
        await output.media(Buffer.alloc(size), AbortSignal.timeout(1500));
      }
      output.end();
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const response = await fetch('http://127.0.0.1:' + server.address().port, { signal: AbortSignal.timeout(4000) });
  assert.equal(
    (await response.arrayBuffer()).byteLength,
    sizes.reduce((total, size) => total + size + 5, 5),
  );
});

test('native window reports only interior catalogue borders on an opted-in diagnostic stream', () => {
  const ordered = [
    { start: 60, duration: 60 },
    { start: 120, duration: 60 },
    { start: 180, duration: 60 },
  ];
  const run = archiveRun({ ordered }, ordered[0]);
  for (const traced of [false, true]) {
    const response = {
      writeHead(_status, headers) {
        this.headers = headers;
      },
      flushHeaders() {},
    };
    archiveOutput(response, {}, true, false).format(
      'video/mp4; codecs="avc1.42E01E"\t0\t180\tnative-window\tsource-clock-absolute',
      {
        run,
        trace: traced ? { started: performance.now() } : undefined,
      },
    );
    assert.equal(response.headers['X-Camera-Run-End'], '180');
    assert.equal(response.headers['X-Camera-Source-Clock'], 'absolute');
    assert.equal(response.headers['X-Camera-Native-Borders'], traced ? '60' : undefined);
    assert.equal(response.headers['X-Camera-Archive-Receipt-Version'], traced ? '2' : undefined);
  }
});

test('only the caller opting into the extended archive run sees eleven minutes', () => {
  const ordered = Array.from({ length: 14 }, (_, i) => ({ start: 60 + i * 60, duration: 60 }));
  assert.equal(archiveRun({ ordered }, ordered[0]).end, 360);
  const extended = archiveRun({ ordered }, ordered[0], 660);
  assert.equal(extended.end, 720);
  assert.equal(extended.following.length, 10);
});

test('a slow HTTP reader applies backpressure and disconnect settles the pending write', async t => {
  const writing = Promise.withResolvers();
  const settled = Promise.withResolvers();
  let sent = 0;
  const server = createServer(async (_request, response) => {
    const output = archiveOutput(response, {}, true, false);
    output.format('video/mp4');
    try {
      writing.resolve(response);
      for (let n = 0; n < 64; n++) {
        await output.media(Buffer.alloc(1024 * 1024));
        sent++;
      }
      settled.resolve();
    } catch (error) {
      settled.resolve(error);
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const req = get('http://127.0.0.1:' + server.address().port);
  const [client] = await once(req, 'response');
  client.pause();
  const response = await writing.promise;
  for (let n = 0; !response.writableLength && n < 100; n++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(response.writableLength > 0 && sent < 64);
  client.destroy();
  assert.ok((await settled.promise) instanceof Error);
  assert.equal(response.listenerCount('close'), 0);
});

test('a cancelled frame removes its close listener before the write callback arrives', async () => {
  const response = Object.assign(new EventEmitter(), {
    write() {
      return false;
    },
  });
  const abort = new AbortController();
  const pending = archiveOutput(response, {}, false, false).media(Buffer.alloc(10), abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(response.listenerCount('close'), 0);
});

test('archive groups adjacent card clips but stops at gaps or the playback limit', () => {
  const ordered = [
    { start: 60, duration: 60 },
    { start: 121, duration: 239 },
    { start: 360, duration: 1 },
  ];
  assert.deepEqual(archiveRun({ ordered }, ordered[0]), {
    clip: ordered[0],
    clipEnd: 120,
    following: [ordered[1]],
    end: 360,
  });
  const gap = [
    { start: 0, duration: 60 },
    { start: 62, duration: 20 },
  ];
  assert.deepEqual(archiveRun({ ordered: gap }, gap[0]), { clip: gap[0], clipEnd: 60, following: [], end: 60 });
});

test('window planning distinguishes an indexed offer, partial catalogue, rounded gap and invalid metadata', () => {
  const ordered = [
    { start: 60, duration: 60 },
    { start: 120, duration: 30 },
    { start: 151, duration: 10 },
  ];
  const run = archiveRun({ ordered }, ordered[0]);
  const options = { rolling: true, speed: 1, endType: 'absent' };
  assert.deepEqual(planArchiveWindow({ ordered }, run, options), {
    reason: 'offered',
    catalogue: 'complete',
    boundaryMs: 0,
    next: ordered[1],
  });
  assert.deepEqual(planArchiveWindow({ ordered, partial: true }, run, options), {
    reason: 'partial-candidate',
    catalogue: 'partial',
    boundaryMs: 0,
    next: { ...ordered[1], provisional: true },
  });
  assert.equal(
    planArchiveWindow({ ordered, partial: true }, run, { ...options, declaredEnd: 150, endType: 'valid' }).reason,
    'one-second-gap',
  );
  assert.equal(planArchiveWindow({ ordered, stale: true }, run, options).catalogue, 'stale');
  assert.equal(
    planArchiveWindow({ ordered }, run, { ...options, declaredEnd: 150, endType: 'valid' }).reason,
    'one-second-gap',
  );
  assert.equal(planArchiveWindow({ ordered }, run, { ...options, endType: 'invalid' }).reason, 'invalid-end');
  assert.equal(planArchiveWindow({ ordered }, run, { ...options, rolling: false }).reason, 'disabled');
});

test('worker end omitted uses the clip boundary, invalid end cannot offer a successor', () => {
  for (const [field, endType] of [
    ['', 'absent'],
    ['\t0', 'invalid'],
    ['\t129', 'invalid'],
    ['\tbroken', 'invalid'],
  ]) {
    const ordered = [
      { start: 60, duration: 60 },
      { start: 120, duration: 8 },
    ];
    const run = archiveRun({ ordered }, ordered[0]);
    const response = {
      writeHead(_status, headers) {
        this.headers = headers;
      },
      flushHeaders() {},
    };
    archiveOutput(response, {}, true, false).format('video/mp4; codecs="avc1.42E01E"\t0' + field, {
      run,
      trace: { started: performance.now(), queuedMs: 7 },
      planWindow: (declaredEnd, endType) =>
        planArchiveWindow({ ordered }, run, { rolling: true, speed: 1, declaredEnd, endType }),
    });
    const trace = JSON.parse(response.headers['X-Camera-Archive-Decision']);
    assert.equal(trace.declaredEnd, endType);
    assert.equal(trace.reason, endType === 'absent' ? 'offered' : 'invalid-end');
    assert.equal(trace.queuedMs, 7);
    assert.equal(response.headers['X-Camera-Next-Window'], endType === 'absent' ? '1:120:8' : undefined);
    assert.equal(trace.start, undefined);
  }
});

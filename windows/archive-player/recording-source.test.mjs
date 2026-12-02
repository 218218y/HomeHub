import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { openReviewLease, recordingMedia } from './recording-source.mjs';
import { loopbackMedia } from './loopback-media.mjs';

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
  assert.equal(await read(Buffer.concat([frame('M', 'init'), frame('M', 'fragment'),
    frame('A', '{"reason":"continuation"}'), frame('X', '1750000000')]), stats), 'initfragment');
  assert.deepEqual(stats, { inputBytes: 12, receipt: { reason: 'continuation' }, terminal: 'complete', next: 1750000000 });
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
  const relay = await loopbackMedia({ type: 'video/x-matroska', signal: new AbortController().signal,
    async write(sink) { connections++; sink.end('123'); },
  });
  try {
    assert.equal((await fetch(relay.url + 'extra')).status, 404);
    assert.equal((await fetch(relay.url, { headers: { Origin: 'https://example.org' } })).status, 404);
    assert.equal((await fetch(relay.url, { headers: { Range: 'bytes=1-' } })).status, 404);
    assert.equal(await (await fetch(relay.url)).text(), '123');
    assert.equal((await fetch(relay.url)).status, 404);
    assert.equal(connections, 1);
  } finally { relay.close(); }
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
    await assert.rejects(openReviewLease(origin + '/waiting-for-headers', AbortSignal.timeout(1000), 100),
      /did not open/);
  } finally {
    controller.abort();
    server.close();
    server.closeAllConnections();
  }
});

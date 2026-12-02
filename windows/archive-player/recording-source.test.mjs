import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordingMedia } from './recording-source.mjs';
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
  await assert.rejects(read(Buffer.concat([frame('M', 'init'), frame('E', 'clipIncomplete')])), /incomplete/);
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

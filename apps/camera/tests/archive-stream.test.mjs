import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaChunks } from '../public/archive-stream.js';

const errors = { clipIncomplete: 'Incomplete', timedOut: 'Timeout' };
function frame(kind, value = '') {
  const payload = Buffer.from(value);
  const header = Buffer.alloc(5);
  header.write(kind);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
async function* split(bytes, step) {
  for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step);
}
async function read(
  bytes,
  { step = bytes.length, framed = true, separateInit = false, limit = 1024, completion = {} } = {},
) {
  const chunks = [];
  for await (const chunk of mediaChunks(split(bytes, step), framed, completion, limit, separateInit, errors))
    chunks.push(Buffer.from(chunk));
  return { chunks, completion };
}

test('framed playback preserves exact media and receipt across every header and payload split', async () => {
  const bytes = Buffer.concat([
    frame('M', 'init'),
    frame('M', 'first'),
    frame('M', 'second'),
    frame('A', '{"speed":1}'),
    frame('D'),
    frame('X', '1796040002'),
  ]);
  for (let step = 1; step <= bytes.length; step++) {
    const { chunks, completion } = await read(bytes, { step, separateInit: true });
    assert.equal(chunks[0].toString(), 'init');
    assert.equal(Buffer.concat(chunks).toString(), 'initfirstsecond');
    assert.deepEqual(completion, {
      bytes: bytes.length,
      report: { speed: 1 },
      downloadable: true,
      terminal: 'complete',
      next: 1796040002,
    });
  }
});

test('large fragmented media uses a single bounded payload and emits identical bytes', async () => {
  const media = Buffer.alloc(4 * 1024 * 1024);
  for (let i = 0; i < media.length; i++) media[i] = i % 251;
  const { chunks } = await read(Buffer.concat([frame('M', media), frame('X')]), { step: 1021 });
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0], media);
});

test('reject invalid headers before payload allocation and reject incomplete or trailing data', async () => {
  const header = (kind, size) => {
    const value = frame(kind);
    value.writeUInt32BE(size, 1);
    return value;
  };
  for (const bytes of [
    header('M', 4 * 1024 * 1024 + 1),
    header('A', 1025),
    header('D', 1),
    header('X', 11),
    header('E', 65),
    header('Z', 0),
    frame('M'),
    frame('M', 'no terminal'),
    frame('X').subarray(0, 4),
    Buffer.concat([frame('X'), Buffer.from([1])]),
    Buffer.concat([frame('A', '{}'), frame('A', '{}'), frame('X')]),
    Buffer.concat([frame('A', '[]'), frame('X')]),
    frame('X', '4294967296'),
  ]) {
    for (const step of [1, bytes.length]) await assert.rejects(read(bytes, { step }), /Incomplete/);
  }
  const value = Buffer.concat([frame('A', JSON.stringify({ large: 'x'.repeat(1200) })), frame('X')]);
  assert.equal((await read(value, { limit: 4096, step: 3 })).completion.report.large.length, 1200);
});

test('producer error remains distinguishable and media preceding it is delivered', async () => {
  const completion = {};
  const source = mediaChunks(
    split(Buffer.concat([frame('M', 'first'), frame('E', 'timedOut')]), 200),
    true,
    completion,
    1024,
    false,
    errors,
  );
  assert.equal(Buffer.from((await source.next()).value).toString(), 'first');
  await assert.rejects(source.next(), { message: 'Timeout', code: 'timedOut' });
  assert.equal(completion.terminal, 'producer-error');
});

test('unframed whole-file downloads preserve bytes and cancellation releases the upstream iterator', async () => {
  const bytes = Buffer.from('whole file');
  const result = await read(bytes, { step: 2, framed: false });
  assert.deepEqual(Buffer.concat(result.chunks), bytes);
  let closed = false;
  async function* source() {
    try {
      yield frame('M', 'init');
      assert.fail('read must not continue');
    } finally {
      closed = true;
    }
  }
  for await (const _ of mediaChunks(source(), true, {}, 1024, true, errors)) break;
  assert.equal(closed, true);
});

test('framed transport rejects malformed UTF-8 and BOM-only producer errors without false success', async () => {
  for (const bytes of [
    Buffer.concat([frame('A', Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125])), frame('X')]),
    frame('E', Buffer.from([0xef, 0xbb, 0xbf])),
    frame('E', Buffer.from([255])),
    frame('E', 'bad error'),
  ]) {
    for (const step of [1, bytes.length]) await assert.rejects(read(bytes, { step }), /Incomplete/);
  }
  await assert.rejects(read(frame('E', 'constructor')), { message: 'Incomplete', code: 'constructor' });
});

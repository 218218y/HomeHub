import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { archiveFiles, mp4Boxes } from '../archive-files.mjs';

const MiB = 1024 * 1024;
function header(type, size) {
  const data = Buffer.alloc(8);
  data.writeUInt32BE(size);
  data.write(type, 4, 'ascii');
  return data;
}
const init = Buffer.concat([header('ftyp', 16), Buffer.alloc(8), header('moov', 12), Buffer.alloc(4)]);
const metadata = { type: 'video/mp4', offset: '0' };

test('checks fragmented and extended-size MP4 headers and rejects missing data', () => {
  const largeHeader = Buffer.alloc(16);
  largeHeader.writeUInt32BE(1);
  largeHeader.write('mdat', 4, 'ascii');
  largeHeader.writeBigUInt64BE(27n, 8);
  const data = Buffer.concat([init, largeHeader, Buffer.alloc(11)]);
  const boxes = mp4Boxes();
  for (const byte of data.subarray(0, -1)) boxes.append(Buffer.from([byte]));
  assert.equal(boxes.complete, false);
  boxes.append(data.subarray(-1));
  assert.equal(boxes.complete, true);
  const impossible = mp4Boxes();
  impossible.append(Buffer.concat([init, header('mdat', 4)]));
  assert.equal(impossible.complete, false);
});

test('spools downloads above 16 MiB, retains earlier clips, and removes cancelled files', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-archive-test-'));
  t.after(async () => {
    for (const file of await readdir(dir)) await unlink(path.join(dir, file));
    await rmdir(dir);
  });
  const files = archiveFiles(dir);
  const capture = await files.begin('first');
  assert.ok(capture, 'The download test needs free temporary space');
  const part = Buffer.alloc(MiB, 0x56);
  capture.append(init);
  capture.append(header('mdat', 8 + 18 * MiB));
  for (let i = 0; i < 18; i++) {
    capture.append(part);
    await delay(12);
  }
  assert.equal(await capture.commit(metadata), true);
  const second = await files.begin('second');
  second.append(Buffer.concat([init, header('mdat', 12), Buffer.alloc(4)]));
  assert.equal(await second.commit(metadata), true);
  const cancelled = await files.begin('cancelled');
  cancelled.append(Buffer.concat([init, header('mdat', 12), Buffer.alloc(1)]));
  assert.equal(await cancelled.commit(metadata), false);
  assert.equal(files.get('cancelled'), undefined);
  assert.equal((await readdir(dir)).length, 2);
  const first = files.get('first');
  assert.equal(first.bytes, init.length + 8 + 18 * MiB);
  const bytes = [];
  for await (const chunk of files.read(first, first.bytes - 16, first.bytes - 1)) bytes.push(chunk);
  assert.deepEqual(Buffer.concat(bytes), part.subarray(0, 16));
});

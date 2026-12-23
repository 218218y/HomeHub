import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { archiveFiles, archiveReport, coversClip, mp4Boxes } from '../archive-files.mjs';

const MiB = 1024 * 1024;
function header(type, size) {
  const data = Buffer.alloc(8);
  data.writeUInt32BE(size);
  data.write(type, 4, 'ascii');
  return data;
}
const init = Buffer.concat([header('ftyp', 16), Buffer.alloc(8), header('moov', 12), Buffer.alloc(4)]);
const metadata = { type: 'video/mp4', offset: '0' };

test('a failed eviction stays charged until a later removal succeeds', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'camera-archive-retention-'));
  t.after(async () => {
    for (const file of await readdir(dir)) await unlink(path.join(dir, file));
    await rmdir(dir);
  });
  let blocked;
  let attempts = 0;
  const files = archiveFiles(dir, {
    async unlinkFile(file) {
      if (file === blocked && ++attempts === 1) {
        throw Object.assign(new Error('File is in use'), { code: 'EBUSY' });
      }
      await unlink(file);
    },
  });
  async function capture(key) {
    const clip = await files.begin(key);
    assert.ok(clip);
    void clip.append(Buffer.concat([init, header('mdat', 12), Buffer.alloc(4)]));
    return clip.commit(metadata);
  }

  for (let i = 0; i < 12; i++) assert.equal(await capture(String(i)), true);
  blocked = files.get('0').file;
  const blockedBytes = files.get('0').bytes;
  assert.equal(await capture('overflow'), false);
  assert.equal(files.get('overflow'), undefined);
  assert.equal(attempts, 1);
  assert.deepEqual(files.health(), { failedDeletions: 1, failedDeletionBytes: blockedBytes, bytes: 12 * blockedBytes });
  assert.ok((await readdir(dir)).includes(path.basename(blocked)));
  assert.equal((await readdir(dir)).length, 12);
  await files.close();
  assert.equal(attempts, 2);
  assert.deepEqual(files.health(), { failedDeletions: 0, failedDeletionBytes: 0, bytes: 0 });
  assert.deepEqual(await readdir(dir), []);
});

test('a complete MP4 needs video coverage and any observed audio to be verified for export', () => {
  const clip = { start: 1700000000, duration: 60 };
  const report = {
    start: clip.start,
    firstMs: 100,
    lastMs: 59300,
    videoMs: 59200,
    maxGapMs: 80,
    audioMs: 59000,
    audioSeen: true,
    speed: 1,
    reason: 'finished',
  };
  assert.deepEqual(archiveReport(JSON.stringify(report)), report);
  assert.equal(coversClip(clip, report), true);
  for (const change of [
    { firstMs: 2000 },
    { lastMs: 58000 },
    { videoMs: 58000 },
    { maxGapMs: 800 },
    { audioMs: 0 },
    { audioMs: 56000 },
    { audioMs: null },
    { speed: 4 },
    { reason: 'clipIncomplete' },
    { start: clip.start + 1 },
  ])
    assert.equal(coversClip(clip, { ...report, ...change }), false, JSON.stringify(change));
  assert.equal(coversClip(clip, { ...report, audioMs: null, audioSeen: false }), true);
  assert.equal(archiveReport(JSON.stringify({ ...report, lastMs: 0 })), null);
});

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
  void capture.append(init);
  void capture.append(header('mdat', 8 + 18 * MiB));
  const producer = new AbortController();
  for (let i = 0; i < 18; i++) {
    const pending = capture.append(part, producer.signal);
    assert.ok(pending instanceof Promise, 'The download waits for large writes to drain');
    await pending;
  }
  assert.equal(await capture.commit(metadata), true);
  const second = await files.begin('second');
  void second.append(Buffer.concat([init, header('mdat', 12), Buffer.alloc(4)]));
  assert.equal(await second.commit(metadata), true);
  const cancelled = await files.begin('cancelled');
  void cancelled.append(Buffer.concat([init, header('mdat', 12), Buffer.alloc(1)]));
  assert.equal(await cancelled.commit(metadata), false);
  assert.equal(files.get('cancelled'), undefined);
  const partial = await files.begin('partial');
  void partial.append(Buffer.concat([init, header('mdat', 12), Buffer.alloc(4)]));
  assert.equal(await partial.commit(metadata, () => false), false);
  assert.equal(files.get('partial'), undefined);
  assert.equal((await readdir(dir)).length, 2);
  const first = files.get('first');
  assert.equal(first.bytes, init.length + 8 + 18 * MiB);
  const bytes = [];
  for await (const chunk of files.read(first, first.bytes - 16, first.bytes - 1)) bytes.push(chunk);
  assert.deepEqual(Buffer.concat(bytes), part.subarray(0, 16));
  const pending = await files.begin('shutdown');
  void pending.append(init);
  await files.close();
  assert.deepEqual(await readdir(dir), []);
  assert.equal(await files.begin('after-shutdown'), null);
});

test('archive receipt validates versioned fragment timing without treating scan footage as an export', () => {
  const clip = { start: 1700000000, duration: 60 };
  const timing = {
    version: 1,
    video: { timescale: 90000, firstTick: 0, endTick: 5400000, lastDuration: 3600, samples: 1500, largestGap: 0 },
    audio: null,
    ackMs: 60000,
    indexedMs: 60000,
    compressedMs: 0,
    segmentShiftMs: 0,
  };
  const report = {
    start: clip.start,
    firstMs: 0,
    lastMs: 59960,
    videoMs: 60000,
    maxGapMs: 40,
    audioMs: null,
    audioSeen: false,
    speed: 4,
    reason: 'finished',
    timing,
  };
  assert.deepEqual(archiveReport(JSON.stringify(report)), report);
  assert.equal(coversClip(clip, report), false);
  for (const change of [{ version: 2 }, { ackMs: 0 }, { audio: {} }, { video: { ...timing.video, endTick: 100 } }])
    assert.equal(archiveReport(JSON.stringify({ ...report, timing: { ...timing, ...change } })), null);
  assert.equal(archiveReport(JSON.stringify({ ...report, extra: 'x'.repeat(1024) })), null);
});

test('a time-compressed receipt cannot authorize a verified archive export', () => {
  const clip = { start: 1700000000, duration: 60 };
  const report = {
    start: clip.start,
    firstMs: 0,
    lastMs: 59960,
    videoMs: 60000,
    maxGapMs: 300,
    audioMs: null,
    audioSeen: false,
    speed: 1,
    reason: 'finished',
  };
  assert.equal(coversClip(clip, report), true);
  assert.equal(coversClip(clip, { ...report, timing: { compressedMs: 550 } }), false);
  assert.equal(coversClip(clip, { ...report, timing: { segmentShiftMs: 1 } }), false);
});

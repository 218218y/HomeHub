import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { archiveRecordingSource } from '../archive-recording.mts';
import { liveRecordings, liveRecordingSource } from '../live-recording.mts';
import { recordingFragment, recordingInit } from '../live-recording-mp4.mts';

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
}

function words(...values) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
}

function init(video = 'avc1', audio = 'Opus') {
  const tracks = [[1, 'vide', video, 90000], ...(audio ? [[2, 'soun', audio, 48000]] : [])];
  return Buffer.concat([
    box('ftyp', Buffer.from('iso5iso5')),
    box(
      'moov',
      ...tracks.map(([id, role, codec, rate]) =>
        box(
          'trak',
          box('tkhd', words(0, 0, 0, id, 0)),
          box(
            'mdia',
            box('mdhd', words(0, 0, 0, rate, 0)),
            box('hdlr', words(0, 0), Buffer.from(role)),
            box('minf', box('stbl', box('stsd', words(0, 1, 8), Buffer.from(codec)))),
          ),
        ),
      ),
      box('mvex', ...tracks.map(([id]) => box('trex', words(0, id, 1, 0, 0, 0)))),
    ),
  ]);
}

function fragment(id, dts, duration, sample, sync = true) {
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(dts));
  const movie = offset =>
    box(
      'moof',
      box('mfhd', words(0, 10)),
      box(
        'traf',
        box('tfhd', words(0x020038, id, duration, sample.length, sync ? 0x02000000 : 0x01010000)),
        box('tfdt', words(0x01000000), time),
        box('trun', words(1, 1, offset)),
      ),
    );
  return Buffer.concat([movie(movie(0).length + 8), box('mdat', sample)]);
}

const avc = nal => Buffer.concat([words(2), Buffer.from([nal, 1])]);

function parts(bytes) {
  const roots = [];
  for (let offset = 0; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    roots.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  const chunks = [];
  for (let index = 2; index < roots.length; index += 2) {
    chunks.push(recordingFragment(Buffer.concat(roots.slice(index, index + 2))));
  }
  return chunks;
}

test('the direct pilot recognises source codecs and verifies the parameterised random-access sample', () => {
  for (const [codec, nal] of [
    ['avc1', 0x65],
    ['hev1', 0x26],
  ]) {
    for (const audio of ['Opus', 'fLaC', 'mp4a', undefined]) {
      const stream = liveRecordingSource();
      stream.receive('F', Buffer.from('video/mp4'));
      assert.equal(stream.receive('M', init(codec, audio ?? null)), 'init');
      assert.equal(stream.init.audio?.codec, audio);
      assert.equal(recordingInit(stream.init.bytes(false)).audio, undefined);
      assert.ok(recordingFragment(fragment(1, 0, 3000, avc(nal))).keyframe(stream.init.video));
      assert.ok(!recordingFragment(fragment(1, 0, 3000, avc(0x41))).keyframe(stream.init.video));
      assert.equal(stream.receive('F', Buffer.from('video/mp4')), 'invalid');
    }
  }
});

async function inDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'homehub-live-recording-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const owner = { camera: 'camera', view: 'view', tab: 'tab', generation: 'live' };

async function statusWhenSaved(manager, id) {
  for (let i = 0; i < 100; i++) {
    const status = manager.status(id, owner);
    if (['ready', 'partial', 'failed'].includes(status.state)) return status;
    await delay(20);
  }
  assert.fail('recording did not finalize');
}

test('one existing media generation produces a playable timeline without lookahead audio or pre-key frames', async () =>
  inDirectory(async directory => {
    const manager = liveRecordings(directory);
    const media = recordingInit(init());
    assert.equal(manager.start('recording', owner, media, true).state, 'arming');
    assert.equal(manager.start('recording', owner, media, false).audio, true);
    assert.throws(() => manager.start('conflict', owner, media, true), { message: 'recordingBusy' });
    assert.throws(() => manager.stop('recording', { ...owner, tab: 'other' }), { message: 'recordingNotFound' });
    assert.throws(() => manager.status('recording', { ...owner, generation: 'old' }), { message: 'recordingNotFound' });
    manager.receive('obsolete', fragment(1, 90000, 3600, avc(0x65)));
    manager.receive('live', fragment(1, 90000, 3600, avc(0x41)));
    assert.equal(manager.status('recording', owner).state, 'arming');
    manager.receive('live', fragment(1, 93600, 3600, avc(0x65)));
    manager.receive('live', fragment(2, 49920, 960, Buffer.from([1])));
    manager.receive('live', fragment(2, 50880, 960, Buffer.from([2])));
    manager.receive('live', fragment(2, 51840, 960, Buffer.from([3])));
    assert.equal(manager.stop('recording', owner).state, 'finalizing');
    const result = await statusWhenSaved(manager, 'recording');
    assert.equal(result.state, 'ready');
    assert.equal(result.durationMs, 40);
    const key = manager.ticket('recording', owner);
    const { file, filename } = await manager.download(key);
    try {
      assert.deepEqual(await readdir(directory), [filename]);
      assert.deepEqual(
        parts(await file.readFile()).map(({ id, dts }) => [id, Number(dts)]),
        [
          [1, 0],
          [2, 0],
          [2, 960],
        ],
      );
    } finally {
      await file.close();
    }
    await assert.rejects(manager.download(key), { message: 'recordingNotFound' });
    await manager.drain();
  }));

test('overflow and source changes preserve the closed prefix and leave the live source independent', async () =>
  inDirectory(async directory => {
    const manager = liveRecordings(directory, { queueBytes: 4096 });
    const media = recordingInit(init());
    manager.start('overflow', owner, media, false);
    manager.receive('live', fragment(1, 90000, 3600, avc(0x65)));
    manager.receive('live', fragment(1, 93600, 3600, Buffer.alloc(8192)));
    manager.receive('live', fragment(1, 97200, 3600, avc(0x41)));
    const overflow = await statusWhenSaved(manager, 'overflow');
    assert.equal(overflow.state, 'partial');
    assert.equal(overflow.reason, 'recordingBacklog');
    assert.match(overflow.filename, /\.partial\.mp4$/);
    manager.start('broken', owner, media, false);
    manager.receive('live', fragment(1, 90000, 3600, avc(0x65)));
    manager.receive('live', fragment(1, 98000, 3600, avc(0x41)));
    assert.equal((await statusWhenSaved(manager, 'broken')).reason, 'recordingClockChanged');
    manager.start('before-key', owner, media, false);
    manager.stop('before-key', owner);
    await manager.drain();
    assert.equal(manager.status('before-key', owner).state, 'failed');
    assert.equal((await readdir(directory)).length, 2);
  }));

test('archive recording writes only the observed prefix of a read-ahead window', async () =>
  inDirectory(async directory => {
    const manager = liveRecordings(directory);
    const source = archiveRecordingSource(
      bytes => manager.receive(source.generation, bytes),
      reason => manager.end(source.generation, reason),
    );
    source.receive('F', Buffer.from('video/mp4; codecs="avc1.42E01E"'));
    source.receive('M', init('avc1', null));
    // All five frames are on disk or in memory before the user taps record.
    for (const [frame, nal] of [
      [0, 0x65],
      [100, 0x41],
      [200, 0x65],
      [300, 0x41],
      [400, 0x41],
    ]) {
      source.receive('M', fragment(1, frame * 90, 9000, avc(nal)));
    }
    const archiveOwner = { ...owner, generation: source.generation };
    source.canStart(60);
    manager.start('presented', archiveOwner, source.init, false);
    source.start(60);
    source.progress(150);
    assert.equal(manager.status('presented', archiveOwner).state, 'arming');
    source.progress(335);
    source.progress(150);
    manager.stop('presented', archiveOwner);
    source.stopped();
    await manager.drain();
    const key = manager.ticket('presented', archiveOwner);
    const { file } = await manager.download(key).catch(error => {
      assert.fail(error.message);
    });
    try {
      assert.deepEqual(
        parts(await file.readFile()).map(({ dts }) => Number(dts)),
        [0, 9000],
      );
    } finally {
      await file.close();
    }
  }));

test('a recording goes on from one archive window to the next on one timeline', async () =>
  inDirectory(async directory => {
    const manager = liveRecordings(directory);
    const window = () => {
      const source = archiveRecordingSource(
        bytes => manager.receive(source.generation, bytes),
        reason => manager.end(source.generation, reason),
      );
      source.receive('F', Buffer.from('video/mp4; codecs="avc1.42E01E"'));
      source.receive('M', init());
      return source;
    };
    const video = (source, frame, nal) => source.receive('M', fragment(1, frame * 9000, 9000, avc(nal)));
    const audio = (source, dts) => source.receive('M', fragment(2, dts, 4800, Buffer.from([1])));
    const first = window();
    video(first, 0, 0x65);
    audio(first, 0);
    video(first, 1, 0x41);
    audio(first, 4800);
    const before = { ...owner, generation: first.generation };
    manager.start('joined', before, first.init, true);
    first.start(0, -1);

    const second = window();
    // What the camera sends before its keyframe cannot be shown after another window.
    video(second, 0, 0x41);
    audio(second, 0);
    video(second, 1, 0x65);
    audio(second, 4800);
    video(second, 2, 0x41);
    first.finish();
    const after = { ...owner, generation: second.generation };
    const other = recordingInit(init('hev1'));
    assert.throws(() => manager.follow('joined', before, second.generation, other), {
      message: 'recordingSourceChanged',
    });
    assert.equal(manager.follow('joined', before, second.generation, second.init).state, 'recording');
    second.start(0, -1);
    second.progress(200);
    // The window that ended has nothing to say about this recording any more.
    manager.end(first.generation, 'recordingArchiveInterrupted');
    assert.throws(() => manager.status('joined', before), { message: 'recordingNotFound' });
    manager.stop('joined', after);
    await manager.drain();
    const status = manager.status('joined', after);
    assert.equal(status.state, 'ready');
    assert.equal(status.durationMs, 400);
    const { file } = await manager.download(manager.ticket('joined', after));
    try {
      const written = parts(await file.readFile()).map(({ id, dts }) => [id, Number(dts)]);
      const track = wanted => written.filter(([id]) => id === wanted).map(([, dts]) => dts);
      assert.deepEqual(track(1), [0, 9000, 18000, 27000]);
      assert.deepEqual(track(2), [0, 4800, 9600]);
    } finally {
      await file.close();
    }
  }));

test('stop seals video immediately and accepts late audio only inside the sealed timeline', async () =>
  inDirectory(async directory => {
    const manager = liveRecordings(directory);
    manager.start('tail', owner, recordingInit(init()), true);
    for (const [index, nal] of [
      [0, 0x65],
      [1, 0x41],
      [2, 0x41],
    ]) {
      manager.receive('live', fragment(1, index * 9000, 9000, avc(nal)));
    }
    manager.receive('live', fragment(2, 0, 4800, Buffer.from([1])));
    assert.equal(manager.stop('tail', owner).state, 'finalizing');
    manager.receive('live', fragment(1, 27000, 9000, avc(0x41)));
    manager.receive('live', fragment(2, 4800, 4800, Buffer.from([2])));
    manager.receive('live', fragment(2, 9600, 4800, Buffer.from([3])));
    manager.receive('live', fragment(2, 14400, 4800, Buffer.from([4])));
    const result = await statusWhenSaved(manager, 'tail');
    assert.equal(result.state, 'ready');
    assert.equal(result.durationMs, 300);
    const { file } = await manager.download(manager.ticket('tail', owner));
    try {
      assert.deepEqual(
        parts(await file.readFile()).map(({ id, dts }) => [id, Number(dts)]),
        [
          [1, 0],
          [1, 9000],
          [1, 18000],
          [2, 0],
          [2, 4800],
          [2, 9600],
        ],
      );
    } finally {
      await file.close();
    }
    await manager.drain();
  }));

test('a live codec update invalidates the old init and prepares later captures with the new one', () => {
  const source = liveRecordingSource();
  source.receive('F', Buffer.from('video/mp4'));
  assert.equal(source.receive('M', init('avc1')), 'init');
  assert.equal(source.init.video.codec, 'avc1');
  assert.equal(source.receive('Q', Buffer.from('video/mp4; codecs="hvc1.1.6.L153.B0"')), 'reconfigure');
  assert.equal(source.init, undefined);
  assert.equal(source.receive('M', init('hev1')), 'init');
  assert.equal(source.init.video.codec, 'hev1');
});

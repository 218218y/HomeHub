import assert from 'node:assert/strict';
import { mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeviceError } from '../device-protocol.mts';
import { fastVideoHead, keptPictures } from '../fast-video-file.mts';
import { endedHours, pictureCount, pictureMoments, validHours, validPlan } from '../fast-video-rules.mts';
import { fastVideos } from '../fast-videos.mts';
import { boxes, children, one } from '../live-recording-mp4.mts';
import { localInstants, localParts } from '../public/archive-timeline-model.js';

const words = (...values) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
};
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
};
/** The description of a film without sound, as the native tool sends it. */
const format = (width = 1920) =>
  Buffer.concat([
    box('ftyp', Buffer.from('iso5iso5')),
    box(
      'moov',
      box('mvhd', words(0, 0, 0, 1000, 0), Buffer.alloc(80)),
      box(
        'trak',
        box('tkhd', words(0, 0, 0, 1, 0, 0, width)),
        box(
          'mdia',
          box('mdhd', words(0, 0, 0, 90000, 0)),
          box('hdlr', words(0, 0), Buffer.from('vide')),
          box('minf', box('vmhd', words(1)), box('stbl', box('stsd', words(0, 1, 8), Buffer.from('hev1')))),
        ),
      ),
      box('mvex', box('trex', words(0, 1, 1, 0, 0, 0))),
    ),
  ]);
const at = (date, time) => localInstants(date, time)[0];

async function folder(t) {
  const directory = await mkdtemp(join(tmpdir(), 'fast-videos-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('a fast video shows evenly spread moments, and never one whole picture twice', () => {
  const day = pictureMoments({ from: 1000, to: 1000 + 86400, length: 30 });
  assert.equal(day.length, 450);
  assert.equal(day[0], 1000 + 96);
  assert.equal(day.at(-1), 1000 + 86400 - 96);
  assert.equal(pictureCount(600, 60), 150);
});

test('hours and plans are checked before they are kept', () => {
  const now = 1_798_000_000;
  const hours = { from: now - 7200, to: now, length: 30 };
  assert.equal(validHours(hours, now), true);
  assert.equal(validHours({ ...hours, to: now + 3600 }, now), true, 'hours that did not end yet are allowed');
  for (const wrong of [{ to: now - 7100 }, { length: 31 }, { from: now - 8 * 86400 }, { from: '1' }, { to: undefined }])
    assert.equal(validHours({ ...hours, ...wrong }, now), false);
  const plan = { days: [6, 0], from: '22:00', to: '06:00', length: 15 };
  assert.equal(validPlan(plan), true);
  for (const wrong of [
    { days: [] },
    { days: [1, 1] },
    { days: [7] },
    { from: '24:00' },
    { to: '22:05' },
    { days: 'all' },
  ])
    assert.equal(validPlan({ ...plan, ...wrong }), false);
});

test('the hours of a plan belong to the day they begin, also over midnight and over a change of the clock', () => {
  const plan = { days: [2], from: '22:00', to: '06:00', length: 15 };
  // 30 December 2026 is a Wednesday, the third day from Monday.
  const thursday = at('2026-12-31', '06:00');
  assert.deepEqual(endedHours(plan, 0, thursday - 1), []);
  assert.deepEqual(endedHours(plan, 0, thursday), [{ from: at('2026-12-30', '22:00'), to: thursday }]);
  assert.deepEqual(endedHours(plan, thursday, thursday + 3600), []);
  const daily = { days: [0, 1, 2, 3, 4, 5, 6], from: '02:30', to: '05:00', length: 15 };
  const [spring] = endedHours(daily, at('2026-03-27', '00:30'), at('2026-03-27', '12:00'));
  assert.deepEqual(
    [spring.from, spring.to].map(value => localParts(value).time),
    ['03:00:00', '05:00:00'],
  );
});

test('the finished file is an ordinary film whose every picture is found and shown equally long', async t => {
  const path = join(await folder(t), 'work');
  const pictures = await keptPictures(path);
  assert.equal(await pictures.add(0, format(), Buffer.from('first')), true);
  assert.equal(await pictures.add(4, format(), Buffer.from('second one')), true);
  assert.equal(await pictures.add(5, format(1280), Buffer.from('other size')), false);
  const bytes = await pictures.save(path + '.mp4', 15);
  await pictures.close();
  const film = await readFile(path + '.mp4');
  assert.equal(film.length, bytes);
  const [ftyp, moov, mdat] = boxes(film);
  assert.deepEqual([ftyp.type, moov.type, mdat.type], ['ftyp', 'moov', 'mdat']);
  assert.equal(film.toString('latin1', mdat.body, mdat.end), 'firstsecond one');
  const movie = children(film, moov);
  assert.equal(
    movie.some(item => item.type === 'mvex'),
    false,
  );
  const media = children(film, one(children(film, one(movie, 'trak')), 'mdia'));
  assert.equal(film.readUInt32BE(one(media, 'mdhd').body + 16), 12000);
  assert.equal(film.readUInt32BE(one(movie, 'mvhd').body + 16), 133);
  const table = children(film, one(children(film, one(media, 'minf')), 'stbl'));
  const values = type => {
    const { body, end } = one(table, type);
    return Array.from({ length: (end - body) / 4 }, (_, i) => film.readUInt32BE(body + i * 4));
  };
  assert.deepEqual(values('stts'), [0, 1, 2, 6000]);
  assert.deepEqual(values('stsz'), [0, 0, 2, 5, 10]);
  assert.deepEqual(values('stco'), [0, 1, mdat.body]);
  assert.throws(() => fastVideoHead(format(), [], 15));
});

test('pictures that were kept survive a cut in the middle of a write', async t => {
  const path = join(await folder(t), 'work');
  let pictures = await keptPictures(path);
  await pictures.add(2, format(), Buffer.from('whole'));
  await pictures.close();
  const file = await open(path, 'a');
  await file.write(Buffer.concat([words(500, 3), Buffer.from('cut')]));
  await file.close();
  pictures = await keptPictures(path);
  assert.deepEqual([pictures.count, pictures.last], [1, 2]);
  await pictures.add(3, format(), Buffer.from('next'));
  await pictures.save(path + '.mp4', 15);
  await pictures.close();
  assert.match((await readFile(path + '.mp4')).toString('latin1'), /wholenext$/);
});

const hour = 3600;
/** A service with a clock and a camera of the test. */
async function service(t, options = {}) {
  const directory = options.directory ?? (await folder(t));
  const world = { now: 1_798_000_000, busy: false, asked: [], fail: undefined, viewer: undefined, free: 1e12 };
  const videos = fastVideos({
    directory,
    now: () => world.now,
    freeBytes: async () => world.free,
    camera: async identity =>
      identity === 'gone'
        ? undefined
        : {
            target: { did: identity },
            async whileIdle(signal, read) {
              if (world.busy) return;
              world.viewer = new AbortController();
              await read(AbortSignal.any([signal, world.viewer.signal]));
            },
          },
    async read(target, hours, signal, work) {
      if (world.fail) throw world.fail;
      await work({
        async at(moment) {
          signal.throwIfAborted();
          world.asked.push(moment);
          await world.onPicture?.(signal);
          signal.throwIfAborted();
          return world.empty?.(moment) ? undefined : { format: format(), picture: Buffer.from('p') };
        },
      });
    },
  });
  t.after(() => videos.close());
  await videos.start();
  const until = async (state, camera = 'yard') => {
    for (let i = 0; i < 400; i++) {
      const [video] = (await videos.report(camera)).videos;
      if (video && (typeof state === 'function' ? state(video) : video.state === state)) return video;
      videos.look();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('the video did not become ' + state);
  };
  return { directory, world, videos, until };
}
const past = now => ({ from: now - 2 * hour, to: now - hour, length: 15 });

test('an ordered video is made, opened only for its own camera, and removed with its file', async t => {
  const { directory, world, videos, until } = await service(t);
  world.empty = moment => moment > world.now - hour - 60;
  await videos.order('yard', past(world.now));
  const video = await until('ready');
  assert.equal(world.asked.length, 225);
  assert.ok(video.seconds > 14 && video.seconds < 15);
  const { path, bytes } = await videos.open('yard', video.id);
  assert.equal((await readFile(path)).length, bytes);
  await assert.rejects(videos.open('door', video.id), { message: 'fastVideoMissing' });
  await assert.rejects(videos.remove('door', video.id), { message: 'fastVideoMissing' });
  // The pictures that it was made of are removed only after it was said to be ready.
  const files = async () => (await readdir(directory)).sort();
  for (let i = 0; i < 400 && (await files()).length > 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await files(), [video.id + '.mp4', 'list.json'].sort());
  await videos.remove('yard', video.id);
  assert.deepEqual(await readdir(directory), ['list.json']);
});

test('hours that did not end wait, and a viewer interrupts the work without losing a picture', async t => {
  const { world, videos, until } = await service(t);
  const to = world.now + hour;
  await videos.order('yard', { from: world.now - hour, to, length: 15 });
  assert.equal((await until('scheduled')).problem, undefined);
  assert.equal(world.asked.length, 0);
  world.now = to + 151;
  let opened = false;
  world.onPicture = () => {
    if (world.asked.length !== 100 || opened) return;
    opened = true;
    world.busy = true;
    world.viewer.abort(new Error('a page opened the camera'));
  };
  const waiting = await until(video => video.problem);
  assert.deepEqual([waiting.state, waiting.problem], ['waiting', 'fastVideoWaits']);
  assert.equal(world.asked.length, 100);
  world.busy = false;
  world.now += 60;
  await until('ready');
  // Only the picture that was being read is read again.
  assert.equal(world.asked.length, 226);
  assert.equal(new Set(world.asked).size, 225);
});

test('another start of the service goes on from the kept pictures', async t => {
  const first = await service(t);
  await first.videos.order('yard', past(first.world.now));
  const held = Promise.withResolvers();
  first.world.onPicture = signal => {
    if (first.world.asked.length < 50) return undefined;
    held.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  await held.promise;
  await first.videos.close();
  const second = await service(t, { directory: first.directory });
  await second.until('ready');
  assert.equal(second.world.asked.length, 225 - 49);
});

test('a fault is told and tried again later, and after two days the video is given up', async t => {
  const { world, videos, until } = await service(t);
  world.fail = new DeviceError('archiveCardMissing');
  await videos.order('yard', past(world.now));
  assert.equal((await until(video => video.problem)).problem, 'archiveCardMissing');
  world.now += 3 * 86400;
  assert.equal((await until('failed')).problem, 'archiveCardMissing');
});

test('a full disk stops the work before it begins, and hours without recordings say so', async t => {
  const { world, videos, until } = await service(t);
  world.free = 1000;
  await videos.order('yard', past(world.now));
  assert.equal((await until(video => video.problem)).problem, 'fastVideoDiskFull');
  assert.equal(world.asked.length, 0);
  world.free = 1e12;
  world.empty = () => true;
  world.now += hour;
  assert.equal((await until('failed')).problem, 'fastVideoEmpty');
});

test('a plan makes one video of each time its hours end, and the removed ones do not return', async t => {
  const { world, videos, until } = await service(t);
  world.now = at('2026-12-28', '12:00');
  await videos.plan('yard', { days: [0, 1], from: '08:00', to: '18:00', length: 15 });
  videos.look();
  assert.deepEqual((await videos.report('yard')).videos, []);
  world.now = at('2026-12-28', '18:10');
  const monday = await until('ready');
  assert.deepEqual(
    [monday.from, monday.to, monday.planned],
    [at('2026-12-28', '08:00'), at('2026-12-28', '18:00'), true],
  );
  await videos.remove('yard', monday.id);
  world.now = at('2026-12-31', '09:00');
  const tuesday = await until('ready');
  assert.equal(tuesday.from, at('2026-12-29', '08:00'));
  const report = await videos.report('yard');
  assert.equal(report.videos.length, 1);
  await assert.rejects(videos.removePlan('door', report.plans[0].id), { message: 'fastVideoMissing' });
  await videos.removePlan('yard', report.plans[0].id);
  assert.deepEqual((await videos.report('yard')).plans, []);
});

test('a damaged list is reported and never replaced', async t => {
  const directory = await folder(t);
  await writeFile(join(directory, 'list.json'), '{"videos":');
  const { videos } = await service(t, { directory });
  await assert.rejects(videos.report('yard'), { message: 'fastVideosUnreadable' });
  await assert.rejects(videos.order('yard', past(1_798_000_000)), { message: 'fastVideosUnreadable' });
  assert.equal(await readFile(join(directory, 'list.json'), 'utf8'), '{"videos":');
});

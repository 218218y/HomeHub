// The files of a fast video. While it is made, the key pictures are kept one after another, so that the work goes on
// from the last one after any interruption. The finished file is an ordinary MP4 of the same pictures, each shown
// equally long. None of them is encoded again, and each stands on its own, so the video can be moved through freely.
import { open } from 'node:fs/promises';
import { boxes, children, one, recordingInit, wrap } from './live-recording-mp4.mts';

/** Marks the description of the film among the pictures. */
const description = 0xffffffff;
const longestPart = 16 * 1024 * 1024;
const largestFile = 0xffffffff;

const numbers = (...values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => bytes.writeUInt32BE(value, i * 4));
  return bytes;
};
const table = (type: string, ...values: number[]) => wrap(type, [numbers(0, ...values)]);

/** Everything of the MP4 file that stands before its first picture. */
export function fastVideoHead(source: Buffer, sizes: readonly number[], perSecond: number) {
  const init = recordingInit(source);
  const data = init.bytes(false);
  const movie = children(data, one(boxes(data), 'moov'));
  const mvhd = one(movie, 'mvhd', 100);
  const track = children(data, one(movie, 'trak'));
  const media = children(data, one(track, 'mdia'));
  const information = children(data, one(media, 'minf'));
  const samples = children(data, one(information, 'stbl'));
  const pictures = sizes.reduce((sum, size) => sum + size, 0);
  if (data[mvhd.body] !== 0 || !sizes.length) throw new Error('recordingMediaInvalid');
  const each = Math.round(init.video.timescale / perSecond);
  const shown = each * sizes.length;
  const movieTime = Math.round((shown * data.readUInt32BE(mvhd.body + 12)) / init.video.timescale);
  const copy = (box: { start: number; end: number }) => Buffer.from(data.subarray(box.start, box.end));
  /** The same box with its duration, which a film that is sent while it is recorded leaves empty. */
  const lasting = (box: { start: number; end: number }, at: number, duration: number) => {
    const bytes = copy(box);
    bytes.writeUInt32BE(duration, 8 + at);
    return bytes;
  };
  const film = (first: number) =>
    wrap('moov', [
      lasting(mvhd, 16, movieTime),
      wrap('trak', [
        lasting(one(track, 'tkhd', 24), 20, movieTime),
        wrap('mdia', [
          lasting(one(media, 'mdhd', 20), 16, shown),
          copy(one(media, 'hdlr')),
          wrap('minf', [
            ...information.filter(box => box.type !== 'stbl').map(copy),
            wrap('stbl', [
              copy(one(samples, 'stsd')),
              table('stts', 1, sizes.length, each),
              table('stsc', 1, 1, sizes.length, 1),
              table('stsz', 0, sizes.length, ...sizes),
              table('stco', 1, first),
            ]),
          ]),
        ]),
      ]),
    ]);
  const brand = wrap('ftyp', [Buffer.from('isom'), numbers(512), Buffer.from('isomiso2mp41')]);
  const first = brand.length + film(0).length + 8;
  if (first + pictures > largestFile) throw new Error('recordingMediaInvalid');
  return Buffer.concat([brand, film(first), numbers(8 + pictures), Buffer.from('mdat')]);
}

/** The pictures that were read so far. A part that was cut in the middle by a power failure is dropped. */
export async function keptPictures(path: string) {
  const file = await open(path, 'r+').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return open(path, 'w+', 0o600);
    throw error;
  });
  const parts: { at: number; size: number }[] = [];
  let init: Buffer | undefined;
  let last = -1;
  let end = 0;
  try {
    const { size: total } = await file.stat();
    const head = Buffer.alloc(8);
    while (end + head.length <= total) {
      await file.read(head, 0, head.length, end);
      const size = head.readUInt32BE(0);
      const index = head.readUInt32BE(4);
      const at = end + head.length;
      if (!size || size > longestPart || at + size > total) break;
      if (index === description) {
        if (init) break;
        init = Buffer.alloc(size);
        await file.read(init, 0, size, at);
      } else {
        if (!init || index <= last) break;
        last = index;
        parts.push({ at, size });
      }
      end = at + size;
    }
    await file.truncate(end);
  } catch (error) {
    await file.close();
    throw error;
  }

  async function append(index: number, bytes: Buffer) {
    const block = Buffer.concat([numbers(bytes.length, index), bytes]);
    const { bytesWritten } = await file.write(block, 0, block.length, end);
    if (bytesWritten !== block.length) throw new Error('short write');
    end += block.length;
  }

  return {
    get count() {
      return parts.length;
    },
    /** The number of the last moment that has a picture, or -1. */
    get last() {
      return last;
    },
    /** Keeps the picture of one moment. A picture of another size or coding cannot join, and returns false. */
    async add(index: number, format: Buffer, picture: Buffer) {
      if (!init) {
        await append(description, format);
        init = format;
      } else if (!init.equals(format)) return false;
      const at = end + 8;
      await append(index, picture);
      last = index;
      parts.push({ at, size: picture.length });
      return true;
    },
    /** Writes the finished video, and returns its size. */
    async save(target: string, perSecond: number) {
      if (!init) throw new Error('recordingMediaInvalid');
      const head = fastVideoHead(
        init,
        parts.map(part => part.size),
        perSecond,
      );
      const output = await open(target, 'w', 0o600);
      try {
        await output.write(head);
        let bytes = head.length;
        for (const { at, size } of parts) {
          const picture = Buffer.allocUnsafe(size);
          const { bytesRead } = await file.read(picture, 0, size, at);
          if (bytesRead !== size) throw new Error('short read');
          await output.write(picture);
          bytes += size;
        }
        await output.sync();
        return bytes;
      } finally {
        await output.close();
      }
    },
    close: () => file.close(),
  };
}
export type KeptPictures = Awaited<ReturnType<typeof keptPictures>>;

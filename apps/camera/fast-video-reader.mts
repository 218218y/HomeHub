// Reads single pictures of the recordings on a camera's card: it jumps to a moment, takes the first whole picture
// there, and leaves for the next one. An hour of recordings costs as much as the pictures that are taken from it.
import type { CameraTarget } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { bindDeviceSession } from './device-session.mts';
import { startTool } from './device-tool.mts';
import { recordingFragment, recordingInit } from './live-recording-mp4.mts';
import { catalogEntries, type Clip } from './recording-catalog.mts';

export interface RecordedPicture {
  format: Buffer;
  picture: Buffer;
}
/** The recordings of one camera, as long as the connection to it stands. */
export interface PictureReader {
  /** Undefined where nothing was recorded, or where the camera has no picture to give. */
  at: (moment: number) => Promise<RecordedPicture | undefined>;
}
export type ReadPictures = (
  target: CameraTarget,
  hours: { from: number; to: number },
  signal: AbortSignal,
  work: (reader: PictureReader) => Promise<void>,
) => Promise<void>;

const patience = 14000;
const silentPlaces = 3;
/** A camera may not find a whole picture in the last seconds of a file. */
const lastSeconds = 5;
/** What a camera says of one place in its recordings. Another place may still be good. */
const missing = new Set(['clipMissing', 'clipIncomplete']);

export const readPictures: ReadPictures = async (target, { from, to }, signal, work) => {
  const session = bindDeviceSession(await startTool(target, 'session', { review: true }, signal), {
    review: true,
    keepIdle: false,
    signal,
  });

  let silent = 0;

  async function first({ start, duration }: Clip, offset: number): Promise<RecordedPicture | undefined> {
    const enough = new AbortController();
    let format: Buffer | undefined;
    let video: ReturnType<typeof recordingInit>['video'] | undefined;
    let found: RecordedPicture | undefined;
    try {
      await session.command(
        'play',
        { start, duration, speed: 1, offset },
        AbortSignal.any([signal, enough.signal, AbortSignal.timeout(patience)]),
        (kind, bytes) => {
          if (kind !== 'M' || found) return undefined;
          if (!format) {
            const init = recordingInit(bytes);
            video = init.video;
            format = Buffer.from(init.bytes(false));
            return undefined;
          }
          const fragment = recordingFragment(bytes);
          if (fragment.keyframe(video!)) {
            found = { format, picture: Buffer.from(fragment.sample) };
            enough.abort();
          }
          return undefined;
        },
      );
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof DeviceError ? error.message : '';
      // Leaving a recording always ends it with an error. A connection that is gone ends the work.
      if (!found) {
        silent = code === 'timedOut' ? silent + 1 : 0;
        if (session.closing || silent === silentPlaces || !(silent || missing.has(code))) throw error;
      }
    }
    if (found) silent = 0;
    return found;
  }

  try {
    await session.ready;
    const { clips } = catalogEntries(await session.command('catalog', {}, signal));
    const recorded = clips.filter(clip => clip.start < to && clip.start + clip.duration > from);
    await work({
      async at(moment) {
        const clip = recorded.find(({ start, duration }) => start <= moment && start + duration > moment);
        if (!clip) return undefined;
        const latest = Math.max(0, clip.duration - lastSeconds);
        return first(clip, Math.floor(Math.min(moment - clip.start, latest) * 1000));
      },
    });
  } finally {
    await session.stop();
  }
};

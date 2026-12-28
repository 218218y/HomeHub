import { DeviceError } from './device-protocol.mts';
import { recordingFragment } from './live-recording-mp4.mts';
import { liveRecordingSource } from './live-recording.mts';

const byteLimit = 24 * 1024 * 1024;
const fragmentLimit = 4096;

// The player's first MSE window has timestampOffset = 0. This adapter uses
// that window's decode clock. It accepts the pinned mux's single-sample
// fragments with equal presentation/decode time.
export function archiveRecordingSource(deliver: (bytes: Buffer) => void, end: (reason: string) => void) {
  const source = liveRecordingSource();
  const held: { bytes: Buffer; video: boolean; ms: bigint }[] = [];
  let size = 0;
  let evictedVideo = -1n;
  let anchor: bigint | undefined;
  let current: bigint | undefined;
  let unusable = false;

  function failure(reason: string) {
    held.length = 0;
    size = 0;
    unusable = true;
    end(reason);
  }

  function flush() {
    if (anchor === undefined || current === undefined) return;
    const future = [];
    for (const sample of held) {
      if (sample.ms <= current) {
        size -= sample.bytes.length;
        if (sample.ms > anchor) deliver(sample.bytes);
      } else future.push(sample);
    }
    held.length = 0;
    for (const sample of future) held.push(sample);
  }

  return {
    generation: source.generation,
    get init() {
      return unusable ? undefined : source.init;
    },
    receive(kind: string, bytes: Buffer) {
      if (unusable) return;
      const result = source.receive(kind, bytes);
      if (result === 'invalid') return failure('recordingMediaInvalid');
      if (result !== 'fragment' || !source.init) return;
      try {
        const fragment = recordingFragment(bytes);
        const { video, audio } = source.init;
        const track = fragment.id === video.id ? video : fragment.id === audio?.id ? audio : undefined;
        if (!track) return failure('recordingMediaInvalid');
        const isVideo = track === video;
        const ms = (fragment.dts * 1000n) / BigInt(track.timescale);
        if (current !== undefined && ms <= current) {
          if (anchor !== undefined && ms > anchor) deliver(bytes);
          return;
        }
        while (held.length && (size + bytes.length > byteLimit || held.length >= fragmentLimit)) {
          const oldest = held.shift()!;
          size -= oldest.bytes.length;
          if (anchor !== undefined) return failure('recordingArchiveBuffer');
          if (oldest.video) evictedVideo = oldest.ms;
        }
        size += bytes.length;
        held.push({ bytes: Buffer.from(bytes), video: isVideo, ms });
      } catch {
        failure('recordingMediaInvalid');
      }
    },
    canStart(mediaMs: number) {
      if (!source.init || unusable || evictedVideo > BigInt(mediaMs))
        throw new DeviceError('recordingArchiveBuffer', 409);
    },
    /** Records from the shown picture on, or from an earlier `from` when the recording comes from another window. */
    start(mediaMs: number, from = mediaMs) {
      anchor = BigInt(from);
      current = BigInt(mediaMs);
      flush();
    },
    /** The window was shown to its end, and the recording goes on in the next one. */
    finish() {
      if (current !== undefined) for (const { ms } of held) if (ms > current) current = ms;
      flush();
      anchor = current = undefined;
    },
    progress(mediaMs: number) {
      if (unusable || current === undefined) return;
      const next = BigInt(mediaMs);
      // An older polling response may reach the service after a stop or a
      // newer progress request. The browser retires the generation on seek.
      if (next <= current) return;
      if (next - current > 3500n) return failure('recordingPresentationChanged');
      current = next;
      flush();
    },
    stopped() {
      if (current !== undefined && current > evictedVideo) evictedVideo = current;
      anchor = current = undefined;
    },
  };
}

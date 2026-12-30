// Reads the live video of the engine, draws it and passes its sound on. The frames: apps/dreame/docs/robot-camera.md.

import type { soundPlayer } from './soundPlayer';

const kinds = { picture: 0, whole: 1, codec: 2, end: 3, soundForm: 4, sound: 5 } as const;
const headLength = 9;
type Frame = { kind: number; time: number; content: Uint8Array<ArrayBuffer> };

/** Puts frames together from the parts in which they arrive. */
export function frameReader() {
  let waiting = new Uint8Array();
  return (part: Uint8Array): Frame[] => {
    const joined = new Uint8Array(waiting.length + part.length);
    joined.set(waiting);
    joined.set(part, waiting.length);
    const view = new DataView(joined.buffer);
    const frames: Frame[] = [];
    let at = 0;
    while (joined.length - at >= headLength) {
      const end = at + headLength + view.getUint32(at);
      if (end > joined.length) break;
      frames.push({ kind: joined[at + 4]!, time: view.getUint32(at + 5), content: joined.slice(at + headLength, end) });
      at = end;
    }
    waiting = joined.slice(at);
    return frames;
  };
}

// Measured on the robot: pictures are never more than a third of a second apart, and up to half a second late.
const lateMs = 1500;
// Further behind than this, a new connection is quicker than catching up.
const lostMs = 6000;

/** How far the picture is behind the robot, against the quickest picture so far. */
export function pictureDelay() {
  let quickest = Infinity;
  let arrived = 0;
  let behind = 0;
  return {
    picture(time: number, now: number) {
      quickest = Math.min(quickest, now - time);
      behind = now - time - quickest;
      arrived = now;
    },
    state(now: number): 'current' | 'late' | 'lost' {
      const delay = arrived ? Math.max(behind, now - arrived) : 0;
      return delay > lostMs ? 'lost' : delay > lateMs ? 'late' : 'current';
    },
  };
}

export const canPlayVideo = () => typeof VideoDecoder !== 'undefined';

type PlayOptions = {
  shown: () => void;
  late: (late: boolean) => void;
  sound: Pick<ReturnType<typeof soundPlayer>, 'describe' | 'play'>;
  signal: AbortSignal;
};

/** Draws until the video ends, and returns why it ended. `signal` stops it with an error. */
export async function playVideo(
  body: ReadableStream<Uint8Array>,
  canvas: HTMLCanvasElement,
  { shown, late, sound, signal }: PlayOptions,
): Promise<string> {
  const context = canvas.getContext('2d');
  const stop = new AbortController();
  const delay = pictureDelay();
  let codec = '';
  const decoder = new VideoDecoder({
    error: error => stop.abort(error),
    output(picture) {
      if (canvas.width !== picture.displayWidth || canvas.height !== picture.displayHeight) {
        canvas.width = picture.displayWidth;
        canvas.height = picture.displayHeight;
      }
      context?.drawImage(picture, 0, 0);
      picture.close();
      if (!stop.signal.aborted) shown();
    },
  });
  const show = ({ kind, time, content }: Frame) => {
    if (kind === kinds.soundForm) return sound.describe(new TextDecoder().decode(content));
    if (kind === kinds.sound) return sound.play(time, content);
    if (kind === kinds.codec) {
      const next = new TextDecoder().decode(content);
      if (next !== codec) decoder.configure({ codec: next, optimizeForLatency: true });
      codec = next;
      return;
    }
    delay.picture(time, performance.now());
    decoder.decode(
      new EncodedVideoChunk({ type: kind === kinds.whole ? 'key' : 'delta', timestamp: time * 1000, data: content }),
    );
  };
  const watch = window.setInterval(() => {
    const state = delay.state(performance.now());
    if (state === 'lost') stop.abort(new Error('the picture is too late'));
    late(state !== 'current');
  }, 500);
  const reader = body.getReader();
  const ended = AbortSignal.any([signal, stop.signal]);
  const cancel = () => void reader.cancel().catch(() => undefined);
  ended.addEventListener('abort', cancel);
  try {
    const read = frameReader();
    for (;;) {
      const { done, value } = await reader.read();
      ended.throwIfAborted();
      if (done) return 'connectionLost';
      for (const frame of read(value)) {
        if (frame.kind === kinds.end) return new TextDecoder().decode(frame.content);
        show(frame);
      }
    }
  } finally {
    window.clearInterval(watch);
    ended.removeEventListener('abort', cancel);
    stop.abort();
    cancel();
    if (decoder.state !== 'closed') decoder.close();
  }
}

// The way of the voice from the microphone to the engine.

/** 40 milliseconds of 16 kHz, as the robot takes them. */
export const voiceShape = { sampleRate: 16_000, samplesPerFrame: 640 };
const frameMs = 40;
// Two frames in one request keep the number of requests low. Older sound than this is not worth sending.
const together = 2;
const oldestMs = 240;

/** Sends one part after another. A slow connection loses the oldest sound; the voice never falls behind. */
export function speech(send: (sound: Uint8Array<ArrayBuffer>) => Promise<void>, failed: () => void) {
  let waiting: Uint8Array[] = [];
  let sending = false;
  let closed = false;
  const flush = () => {
    if (closed || sending || waiting.length < together) return;
    const sound = new Uint8Array(waiting.length * voiceShape.samplesPerFrame);
    waiting.forEach((frame, at) => sound.set(frame, at * voiceShape.samplesPerFrame));
    waiting = [];
    sending = true;
    send(sound).then(
      () => {
        sending = false;
        flush();
      },
      () => {
        if (!closed) failed();
      },
    );
  };
  return {
    /** `age`: how long ago the frame was spoken, in milliseconds. */
    push(frame: Uint8Array, age: number) {
      if (age < oldestMs) waiting.push(frame);
      waiting = waiting.slice(-oldestMs / frameMs);
      flush();
    },
    close() {
      closed = true;
      waiting = [];
    },
  };
}

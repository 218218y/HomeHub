// Plays the sound that comes with the live video.

// Parts arrive unevenly. A short stock of sound hides that; a long one would be heard late.
const stock = 0.15;
const longest = 0.6;

/** What the engine tells about the sound. Its form: apps/dreame/docs/robot-camera.md. */
function readForm(text: string): AudioDecoderConfig {
  const { description, ...form } = JSON.parse(text) as Omit<AudioDecoderConfig, 'description'> & {
    description: string | null;
  };
  return description ? { ...form, description: Uint8Array.from(atob(description), byte => byte.charCodeAt(0)) } : form;
}

/** Silent until it is switched on. `changed` is told when the robot sends sound, and whether it can be played here. */
export function soundPlayer(changed: (state: 'here' | 'unsupported') => void) {
  let form: AudioDecoderConfig | undefined;
  let context: AudioContext | undefined;
  let decoder: AudioDecoder | undefined;
  let next = 0;

  function hear(data: AudioData) {
    const { numberOfChannels, numberOfFrames, sampleRate } = data;
    if (context) {
      const part = context.createBuffer(numberOfChannels, numberOfFrames, sampleRate);
      for (let planeIndex = 0; planeIndex < numberOfChannels; planeIndex++)
        data.copyTo(part.getChannelData(planeIndex), { planeIndex, format: 'f32-planar' });
      const now = context.currentTime;
      if (next < now) next = now + stock;
      if (next - now < longest) {
        const source = new AudioBufferSourceNode(context, { buffer: part });
        source.connect(context.destination);
        source.start(next);
        next += part.duration;
      }
    }
    data.close();
  }

  function stopDecoder() {
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = undefined;
  }

  function startDecoder() {
    stopDecoder();
    if (!context || !form) return;
    const current = (decoder = new AudioDecoder({
      output: hear,
      error: () => {
        // One broken part does not end the sound of the others.
        if (decoder === current) startDecoder();
      },
    }));
    current.configure(form);
  }

  return {
    describe(text: string) {
      const told = (form = readForm(text));
      if (typeof AudioDecoder === 'undefined') return changed('unsupported');
      void AudioDecoder.isConfigSupported(told).then(
        ({ supported }) => {
          if (form !== told) return;
          changed(supported ? 'here' : 'unsupported');
          if (supported) startDecoder();
          else form = undefined;
        },
        () => changed('unsupported'),
      );
    },
    play(time: number, content: Uint8Array<ArrayBuffer>) {
      if (decoder?.state === 'configured')
        decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: time * 1000, data: content }));
    },
    /** Called in the click itself: a browser lets no page make sound before one. */
    switchOn(on: boolean) {
      if (on === Boolean(context)) return;
      stopDecoder();
      void context?.close().catch(() => undefined);
      context = on ? new AudioContext({ latencyHint: 'interactive' }) : undefined;
      next = 0;
      startDecoder();
    },
  };
}
export type SoundPlayer = ReturnType<typeof soundPlayer>;

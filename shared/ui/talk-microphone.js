// @ts-check
// The microphone of one conversation: its stream, what is heard from it, and how it is found again.

/** @typedef {'missing' | 'busy'} CaptureProblem */

const captureOptions = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false };

// A microphone that is switched off still delivers a stream, only without any
// sound. Real microphones stay far above this level even in a quiet room.
const silentPeak = 1e-6;
// A muted track may still carry the end of the last sound.
const unmutedPeak = 1e-4;
// Inaudible background (-80 dBFS) for complete silence. Opus turns absolute
// silence into empty packets; with this the camera receives an ordinary quiet room.
const backgroundLevel = 1e-4;
const checkMs = 250;
const mutedMs = 500;
const silentMs = 6000;
const reopenMs = 5000;
const waitLimitMs = 120000;
/** @typedef {typeof microphoneTexts.he} MicrophoneTexts */
export const microphoneTexts = {
  he: {
    muted: 'המיקרופון במחשב מכובה ולא שומעים אתכם. הדליקו אותו והמשיכו לדבר',
    silent: 'השיחה פתוחה, אבל לא נקלט קול. אם אתם מדברים, בדקו שהמיקרופון דלוק',
    missing: 'לא נמצא מיקרופון פעיל. הדליקו או חברו אותו והשיחה תמשיך לבד',
    busy: 'אין גישה למיקרופון. בדקו שהוא דלוק ושאין תוכנה אחרת שתופסת אותו',
    gone: 'השיחה נסגרה כי לא נמצא מיקרופון פעיל',
    failed: 'פתיחת השיחה נכשלה',
    blocked: 'המחשב חוסם את המיקרופון. אפשרו גישה למיקרופון בהגדרות הפרטיות של Windows',
    refused: 'דרושה הרשאת מיקרופון',
  },
  en: {
    muted: 'The microphone of this computer is off, so nobody hears you. Turn it on and go on talking',
    silent: 'The conversation is open, but no sound comes in. If you are talking, check that the microphone is on',
    missing: 'No microphone was found. Turn it on or connect it, and the conversation goes on by itself',
    busy: 'The microphone cannot be used. Check that it is on and that no other program holds it',
    gone: 'The conversation was closed because no microphone was found',
    failed: 'The conversation could not be opened',
    blocked: 'This computer blocks the microphone. Allow it in the privacy settings of Windows',
    refused: 'Permission to use the microphone is needed',
  },
};
/** @type {Partial<Record<string, CaptureProblem>>} */
const captureProblems = { NotFoundError: 'missing', NotReadableError: 'busy', AbortError: 'busy' };
/** @param {Error} error @param {MicrophoneTexts} [texts] */
export const captureFailure = (error, texts = microphoneTexts.he) =>
  error.name !== 'NotAllowedError' ? texts.failed : /system/i.test(error.message) ? texts.blocked : texts.refused;
/** @param {Float32Array} samples */
const peakOf = samples => {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
};
// Opening the microphone again must never raise an unexpected permission prompt.
const mayReopen = async () => {
  try {
    return (await navigator.permissions.query({ name: 'microphone' })).state === 'granted';
  } catch {
    return false;
  }
};

// Convert signed PCM16 to G.711 A-law, one byte per mono sample.
/** @param {Float32Array} samples */
export function encodeALaw(samples) {
  return Uint8Array.from(samples, sample => {
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
    const magnitude = pcm < 0 ? -pcm - 1 : pcm;
    const segment = Math.max(0, 24 - Math.clz32(magnitude));
    const step = (magnitude >> Math.max(4, segment + 3)) & 15;
    return ((segment << 4) | step) ^ (pcm < 0 ? 0x55 : 0xd5);
  });
}

/** @param {() => void} fn */
export const cleanup = fn => {
  try {
    fn();
  } catch {
    /* already disposed */
  }
};

/**
 * `encoder`: what the sound is encoded with, when the browser has to be able to do it.
 * `ready` tells that a microphone is connected, and `lost` that no frames will come until another one is found.
 * After `signal` nothing is reported any more, and a permission that arrives late opens nothing.
 * @param {{
 *   shape: {sampleRate: number, samplesPerFrame: number, encoder?: AudioEncoderConfig | undefined}, worklet: string, signal: AbortSignal,
 *   frame: (samples: Float32Array<ArrayBuffer>, startFrame: number, ageMs: number) => void,
 *   changed: () => void, ready: () => void, lost: () => void, failed: () => void, ended: (text: string) => void,
 *   texts?: MicrophoneTexts
 * }} options
 */
export function createMicrophone(options) {
  const { shape, worklet, signal, frame, changed, ready, lost, failed, ended, texts = microphoneTexts.he } = options;
  const { sampleRate, samplesPerFrame } = shape;
  /** @type {AudioContext | undefined} */
  let context;
  /** @type {AudioWorkletNode | undefined} */
  let node;
  /** @type {MediaStreamTrack[] | undefined} */
  let tracks;
  /** @type {MediaStreamTrack | undefined} */
  let track;
  /** @type {MediaStreamAudioSourceNode | undefined} */
  let source;
  /** @type {CaptureProblem | undefined} */
  let waiting;
  /** @type {Record<string, unknown> | undefined} */
  let settings;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let checks;
  let capturing = false;
  let renewed = false;
  let quietMs = 0;
  let waitedMs = 0;
  let captureMs = 0;
  let opened = 0;
  let nextSequence = 0;
  let dropped = 0;
  let peakCaptureMs = 0;

  function release() {
    const [oldTracks, oldSource] = [tracks, source];
    tracks = track = source = undefined;
    oldTracks?.forEach(item => cleanup(() => item.stop()));
    cleanup(() => oldSource?.disconnect());
  }

  /** @param {CaptureProblem} reason */
  function wait(reason) {
    if (!waiting) waitedMs = captureMs = 0;
    waiting = reason;
    changed();
    lost();
  }

  // The previous stream keeps feeding the call until its replacement is connected.
  async function capture() {
    capturing = true;
    /** @type {MediaStreamTrack[] | undefined} */
    let found;
    try {
      const stream = await navigator.mediaDevices.getUserMedia(captureOptions);
      found = stream.getTracks();
      if (signal.aborted || !context) {
        found.forEach(item => item.stop());
        return;
      }
      const next = context.createMediaStreamSource(stream);
      if (node) next.connect(node);
      release();
      tracks = found;
      source = next;
      waiting = undefined;
      opened++;
      const current = (track = found.find(item => item.kind === 'audio') ?? found[0]);
      if (!current) throw new Error('missing microphone track');
      const reported = current.getSettings?.() ?? {};
      settings = Object.fromEntries(
        /** @type {const} */ (['echoCancellation', 'noiseSuppression', 'autoGainControl', 'channelCount', 'sampleRate'])
          .filter(key => typeof reported[key] === 'boolean' || typeof reported[key] === 'number')
          .map(key => [key, reported[key]]),
      );
      current.addEventListener(
        'ended',
        () => {
          if (signal.aborted || track !== current) return;
          release();
          wait('missing');
          void recapture(); // another microphone may already be the default
        },
        { once: true },
      );
      if (node) ready();
    } catch (error) {
      if (tracks !== found) found?.forEach(item => item.stop());
      if (signal.aborted) return;
      const reason = captureProblems[/** @type {Error} */ (error).name];
      if (!reason) throw error;
      if (!track) wait(reason);
    } finally {
      captureMs = 0;
      capturing = false;
    }
  }

  async function recapture(expected = false) {
    if ((!expected && !(await mayReopen())) || signal.aborted || capturing) return;
    try {
      await capture();
    } catch (error) {
      // A working call keeps the stream it already has.
      if (waiting) ended(captureFailure(/** @type {Error} */ (error), texts));
    }
  }

  function check() {
    if (signal.aborted || capturing) return;
    if (!waiting) {
      quietMs += checkMs;
      changed();
      // Some computers bring the sound back only to a newly opened stream.
      if (quietMs >= silentMs && !renewed) {
        renewed = true;
        void recapture();
      }
      return;
    }
    waitedMs += checkMs;
    captureMs += checkMs;
    if (waitedMs >= waitLimitMs) ended(texts.gone);
    else if (captureMs >= reopenMs) {
      captureMs = 0;
      void recapture();
    }
  }

  // A microphone that was plugged in or switched on appears as a new device.
  const devicesChanged = () => {
    if (waiting || quietMs >= mutedMs) void recapture(Boolean(waiting));
  };

  /** @param {Float32Array} samples */
  function hear(samples) {
    const peak = peakOf(samples);
    if (peak > (track?.muted ? unmutedPeak : silentPeak)) {
      quietMs = 0;
      renewed = false;
      changed();
    }
    if (peak <= silentPeak)
      for (let i = 0; i < samples.length; i++) samples[i] = backgroundLevel * (2 * Math.random() - 1);
  }

  /**
   * @param {AudioContext} audio @param {AudioWorkletNode} worker
   * @param {MessageEvent<{samples: Float32Array<ArrayBuffer>, sequence: number, startFrame: number}>} event
   */
  function receive(audio, worker, { data }) {
    if (signal.aborted) return;
    try {
      const { samples, sequence, startFrame } = data;
      // Return one credit even when the frame is too old to be useful.
      worker.port.postMessage({ ack: sequence });
      dropped += Math.max(0, sequence - nextSequence);
      nextSequence = sequence + 1;
      const age = Math.max(0, (audio.currentTime - (startFrame + samplesPerFrame) / sampleRate) * 1000);
      peakCaptureMs = Math.max(peakCaptureMs, Math.round(age));
      hear(samples);
      frame(samples, startFrame, age);
    } catch {
      failed();
    }
  }

  return {
    /** Called in the click itself, so that the sound still starts after a permission prompt. */
    async open() {
      const audio = (context = new AudioContext({ sampleRate }));
      const resume = audio.resume();
      void resume.catch(() => {});
      if (shape.encoder && !(await AudioEncoder.isConfigSupported(shape.encoder)).supported)
        throw new Error('unsupported audio');
      if (signal.aborted) return;
      await capture();
      if (signal.aborted) return;
      await resume;
      await audio.audioWorklet.addModule(worklet);
      if (signal.aborted) return;
      if (audio.sampleRate !== sampleRate) throw new Error('unexpected capture sample rate');
      const worker = (node = new AudioWorkletNode(audio, 'homehub-talk-capture', {
        channelCount: 1,
        channelCountMode: 'explicit',
        numberOfInputs: 1,
        numberOfOutputs: 0,
        processorOptions: { samplesPerFrame },
      }));
      worker.addEventListener('processorerror', failed, { once: true });
      worker.port.onmessage = event => receive(audio, worker, event);
      checks = setInterval(check, checkMs);
      navigator.mediaDevices.addEventListener?.('devicechange', devicesChanged);
      source?.connect(worker);
      if (track) ready();
    },
    /** The microphone itself stops first, and no failure of a disposed node keeps the rest open. */
    close() {
      release();
      clearInterval(checks);
      cleanup(() => navigator.mediaDevices.removeEventListener?.('devicechange', devicesChanged));
      cleanup(() => {
        if (node) node.port.onmessage = null;
      });
      cleanup(() => node?.disconnect());
      cleanup(() => {
        void context?.close().catch(() => {});
      });
    },
    waiting: () => waiting,
    /** How long ago a moment of the captured sound was, in milliseconds. @param {number} seconds */
    age: seconds => Math.max(0, ((context?.currentTime ?? 0) - seconds) * 1000),
    /**
     * What the person should know about the microphone. Silence never ends or delays a call: people pause, and
     * some microphones deliver nothing at all between words.
     * @param {boolean} talking
     */
    notice(talking) {
      if (waiting) return texts[waiting];
      if (talking && track?.muted && quietMs >= mutedMs) return texts.muted;
      return talking && quietMs >= silentMs ? texts.silent : undefined;
    },
    stats: () => ({ dropped, peakCaptureMs, settings, waiting, opened }),
  };
}

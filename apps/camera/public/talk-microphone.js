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
const notices = {
  muted: 'המיקרופון במחשב מכובה ולא שומעים אתכם. הדליקו אותו והמשיכו לדבר',
  silent: 'השיחה פתוחה, אבל לא נקלט קול. אם אתם מדברים, בדקו שהמיקרופון דלוק',
  missing: 'לא נמצא מיקרופון פעיל. הדליקו או חברו אותו והשיחה תמשיך לבד',
  busy: 'אין גישה למיקרופון. בדקו שהוא דלוק ושאין תוכנה אחרת שתופסת אותו',
};
/** @type {Partial<Record<string, CaptureProblem>>} */
const captureProblems = { NotFoundError: 'missing', NotReadableError: 'busy', AbortError: 'busy' };
/** @param {Error} error */
export const captureFailure = error =>
  error.name !== 'NotAllowedError'
    ? 'פתיחת השיחה נכשלה'
    : /system/i.test(error.message)
      ? 'המחשב חוסם את המיקרופון. אפשרו גישה למיקרופון בהגדרות הפרטיות של Windows'
      : 'דרושה הרשאת מיקרופון';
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

/** @param {() => void} fn */
export const cleanup = fn => {
  try {
    fn();
  } catch {
    /* already disposed */
  }
};

/**
 * `ready` tells that a microphone is connected, and `lost` that no frames will come until another one is found.
 * After `signal` nothing is reported any more, and a permission that arrives late opens nothing.
 * @param {{
 *   shape: ReturnType<typeof import('./talk-speech.js').speechShape>, worklet: string, signal: AbortSignal,
 *   frame: (samples: Float32Array<ArrayBuffer>, startFrame: number, ageMs: number) => void,
 *   changed: () => void, ready: () => void, lost: () => void, failed: () => void, ended: (text: string) => void
 * }} options
 */
export function createMicrophone({ shape, worklet, signal, frame, changed, ready, lost, failed, ended }) {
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
      if (waiting) ended(captureFailure(/** @type {Error} */ (error)));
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
    if (waitedMs >= waitLimitMs) ended('השיחה נסגרה כי לא נמצא מיקרופון פעיל');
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
      if (!shape.pcma && !(await AudioEncoder.isConfigSupported(shape.encoder)).supported)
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
      if (waiting) return notices[waiting];
      if (talking && track?.muted && quietMs >= mutedMs) return notices.muted;
      return talking && quietMs >= silentMs ? notices.silent : undefined;
    },
    stats: () => ({ dropped, peakCaptureMs, settings, waiting, opened }),
  };
}

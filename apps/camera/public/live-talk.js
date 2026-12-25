import { readJson } from './bounded-json.js';

/**
 * @typedef {{video?: HTMLVideoElement, metrics?: {mimeType?: unknown} | undefined, resume?: () => unknown}} Player
 * @typedef {{accepted: true, metrics?: unknown, probe?: unknown, dropped?: unknown}} Receipt
 * @typedef {'missing' | 'busy'} CaptureProblem
 * @typedef {ReturnType<ReturnType<typeof speechQueue>['stats']>} SpeechStats
 * @typedef {{view: string | undefined, lease: string, generation: number, probe: number | undefined}} Lease
 * @typedef {Lease & {
 *   pcma: boolean, cancel: AbortController, queue: ReturnType<typeof speechQueue>, encoder?: AudioEncoder,
 *   open?: boolean, closing?: boolean, firstBatch?: ReturnType<typeof setTimeout>
 * }} Speaker
 * @typedef {Lease & {
 *   player: Player | undefined, reservation: object, attempts: number, message: string,
 *   phase?: 'closing' | 'retry' | 'reconnect', detached?: boolean, confirmed?: Promise<void>
 * }} Stopping
 * @typedef {{
 *   view: string | undefined, player: Player | undefined, pcma: boolean, format: typeof format | typeof widebandFormat,
 *   frameDuration: number, frameMs: number, cancel: AbortController, nextSequence: number, captureDropped: number,
 *   peakCaptureMs: number, encoderDropped: number, quietMs: number, captureMs: number, waitedMs: number,
 *   pauses: number, captures: number, reservation: object,
 *   returnAudio: {beforeStart?: unknown, beforeSpeaker?: unknown, start?: unknown},
 *   tracks?: MediaStreamTrack[] | undefined, track?: MediaStreamTrack | undefined,
 *   source?: MediaStreamAudioSourceNode | undefined, context?: AudioContext, node?: AudioWorkletNode,
 *   speaker?: Speaker | undefined, speech?: SpeechStats, probe?: number | undefined,
 *   captureSettings?: Record<string, unknown>, waiting?: CaptureProblem | undefined, renewed?: boolean,
 *   capturing?: boolean, shown?: string, listening?: boolean, checks?: ReturnType<typeof setInterval>,
 *   devicesChanged?: () => void
 * }} Turn
 */

/**
 * What the talk button and its message show. Without a label there is no conversation to act on, and the
 * button says how to open one.
 * @typedef {{
 *   active: boolean, busy: boolean, label: string | undefined, recovery: boolean, message: string, warning: boolean
 * }} TalkView
 */
/** Before any conversation. @type {TalkView} */
export const noTalk = { active: false, busy: false, label: undefined, recovery: false, message: '', warning: false };

/** @param {{talkPCMA?: boolean}} [features] */
export const supportsLiveTalk = features =>
  Boolean(
    window.isSecureContext &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    window.AudioContext &&
    window.AudioWorkletNode &&
    (features?.talkPCMA || (window.AudioData && window.AudioEncoder)),
  );

const format = /** @type {const} */ ({
  codec: 'opus',
  sampleRate: 48000,
  numberOfChannels: 1,
  bitrate: 32000,
  opus: { format: 'opus', frameDuration: 20000, application: 'lowdelay' },
});
const widebandFormat = /** @type {const} */ ({
  codec: 'opus',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitrate: 16000,
  opus: { format: 'opus', frameDuration: 40000, application: 'voip', signal: 'voice' },
});
const captureOptions = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false };

// Convert signed PCM16 to G.711 A-law, one byte per mono sample.
/** @param {Float32Array} samples */
function encodeALaw(samples) {
  return Uint8Array.from(samples, sample => {
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
    const magnitude = pcm < 0 ? -pcm - 1 : pcm;
    const segment = Math.max(0, 24 - Math.clz32(magnitude));
    const step = (magnitude >> Math.max(4, segment + 3)) & 15;
    return ((segment << 4) | step) ^ (pcm < 0 ? 0x55 : 0xd5);
  });
}

// Reserve before the permission prompt; hold until the stop command is acknowledged
// or the native player has been replaced. A second tile must not open its speaker.
export function createTalkCoordinator() {
  /** @type {object | undefined} */
  let owner;
  return {
    /** @param {object} turn */
    acquire(turn) {
      if (owner) return false;
      owner = turn;
      return true;
    },
    /** @param {object | undefined} turn */
    release(turn) {
      if (owner === turn) owner = undefined;
    },
  };
}

const maximumQueuedMs = 240;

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
const captureFailure = error =>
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
// A turn has its context before any microphone or speaker is opened.
/** @param {Turn} turn */
const contextOf = turn => /** @type {AudioContext} */ (turn.context);
// Opening the microphone again must never raise an unexpected permission prompt.
const mayReopen = async () => {
  try {
    return (await navigator.permissions.query({ name: 'microphone' })).state === 'granted';
  } catch {
    return false;
  }
};

/**
 * @param {(packets: string[]) => Promise<{dropped?: unknown, metrics?: unknown} | undefined>} send
 * @param {() => void} fail
 */
export function speechQueue(send, fail, now = () => performance.now(), frameMs = 20) {
  const batchMinimum = 80 / frameMs;
  const queueLimit = maximumQueuedMs / frameMs;
  /** @type {{encoded: string, at: number}[]} */
  const pending = [];
  const stats = {
    submitted: 0,
    acknowledged: 0,
    browserDropped: 0,
    workerDropped: 0,
    peakQueueMs: 0,
    peakReplyMs: 0,
    lastReplyMs: 0,
  };
  let sending = false;
  let closed = false;
  /** @type {unknown} */
  let worker;

  /** @param {number} at */
  function prune(at) {
    while (pending[0] && (pending.length > queueLimit || at - pending[0].at >= maximumQueuedMs)) {
      pending.shift();
      stats.browserDropped++;
    }
  }

  function flush() {
    if (closed || sending) return;
    const at = now();
    prune(at);
    const oldest = pending[0];
    if (!oldest || pending.length < batchMinimum) return;
    stats.peakQueueMs = Math.max(stats.peakQueueMs, Math.round(at - oldest.at));
    const packets = pending.splice(0).map(frame => frame.encoded);
    sending = true;
    stats.submitted += packets.length;
    void send(packets).then(
      result => {
        stats.acknowledged += packets.length;
        stats.lastReplyMs = Math.max(0, Math.round(now() - at));
        stats.peakReplyMs = Math.max(stats.peakReplyMs, stats.lastReplyMs);
        const dropped = Number.isInteger(result?.dropped) ? Number(result?.dropped) : 0;
        if (dropped > 0) stats.workerDropped += dropped;
        worker = result?.metrics ?? worker;
        sending = false;
        flush();
      },
      () => {
        if (!closed) fail();
      },
    );
  }

  return {
    /** @param {string} encoded */
    push(encoded, ageMs = 0) {
      if (closed) return;
      const at = now();
      pending.push({ encoded, at: at - ageMs });
      prune(at);
      flush();
    },
    close() {
      closed = true;
      pending.length = 0;
    },
    stats: () => ({ ...stats, worker }),
  };
}

// Diagnostic metadata only: no microphone samples, device identifiers or URLs.
/** @param {Player | undefined} player */
export function playerAudioState(player) {
  const video = player?.video;
  if (!video) return undefined;
  try {
    const ranges = video.buffered;
    return {
      muted: video.muted,
      volume: video.volume,
      paused: video.paused,
      readyState: video.readyState,
      currentTime: video.currentTime,
      bufferedEnd: ranges?.length ? ranges.end(ranges.length - 1) : undefined,
      mimeType: player.metrics?.mimeType,
    };
  } catch {
    return undefined;
  } // a disposed video must not interrupt speaker cleanup
}

/**
 * @param {{
 *   id: string, owner?: string | undefined, player?: Player | null | undefined,
 *   features?: {talkPCMA?: boolean, talkWideband?: boolean} | undefined
 * }} camera
 * @param {(view: TalkView) => void} show
 * @param {(on: boolean) => void} listen
 * @param {() => void} reconnect
 * @param {{consume?: () => number | undefined, received?: (probe: unknown) => void}} [lab]
 * @param {{request?: typeof fetch, worklet?: string, prepare?: () => boolean}} [options]
 */
export function bindLiveTalk(
  camera,
  show,
  listen,
  reconnect,
  allowed = () => true,
  coordinator = createTalkCoordinator(),
  lab = {},
  mount = '',
  options = {},
) {
  const { request = fetch, worklet = mount + '/assets/talk-capture.js', prepare = () => false } = options;
  const address = mount + '/api/devices/' + camera.id + '/talk';
  /** @type {Turn | undefined} */
  let current;
  /** @type {Stopping | undefined} */
  let stopping;
  let generation = 0;
  /** @type {ReturnType<typeof turnMetrics> | undefined} */
  let lastMetrics;
  let view = noTalk;
  /** @param {Partial<TalkView>} change */
  const publish = change => {
    view = { ...view, ...change };
    show(view);
  };
  /** @param {string} text */
  const say = (text, warning = false) => publish({ message: text, warning });
  /**
   * @param {Lease & {pcma?: boolean, cancel?: AbortController}} turn
   * @param {'start' | 'frames' | 'stop'} action
   * @param {string[]} [packets]
   * @returns {Promise<Receipt>}
   */
  const command = (turn, action, packets) => {
    const signal =
      action === 'stop'
        ? AbortSignal.timeout(3200)
        : AbortSignal.any([...(turn.cancel ? [turn.cancel.signal] : []), AbortSignal.timeout(4500)]);
    return request(address, {
      method: 'POST',
      keepalive: action === 'stop',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'talk' },
      body: JSON.stringify({
        view: turn.view,
        lease: turn.lease,
        generation: turn.generation,
        action,
        packets,
        ...(action === 'start' && turn.pcma && { codec: 'pcma' }),
        ...(action === 'start' && turn.probe && { probe: true, frameMs: turn.probe }),
      }),
    }).then(async response => {
      if (response.ok) {
        const receipt = /** @type {Receipt | null | undefined} */ (
          await readJson(response, signal, 64 * 1024).catch(() => undefined)
        );
        // HTTP success alone does not prove that the native worker accepted a command.
        if (receipt?.accepted === true) return receipt;
        throw new Error('invalid talk receipt');
      }
      if (action === 'stop') {
        const error = /** @type {{error?: unknown} | null} */ (
          await readJson(response, signal, 64 * 1024).catch(() => null)
        );
        throw Object.assign(new Error('speaker stop unconfirmed'), {
          reconnect: response.status === 410 || error?.error === 'cameraUnavailable',
        });
      }
      await response.body?.cancel();
      throw new Error('speaker unavailable');
    });
  };

  /** @param {string} text */
  function clearStop(text) {
    coordinator.release(stopping?.reservation);
    stopping = undefined;
    publish({ busy: false, label: undefined, recovery: false, message: text, warning: false });
  }

  /** @param {Stopping} turn */
  async function confirmStop(turn) {
    turn.phase = 'closing';
    turn.attempts++;
    publish({
      active: false,
      busy: true,
      label: 'סוגר את הדיבור',
      recovery: false,
      message: 'ממתין לסיום פקודת סגירת הרמקול…',
      warning: false,
    });
    try {
      const reply = await command(turn, 'stop');
      if (stopping === turn) {
        if (reply.metrics && lastMetrics) lastMetrics.worker = reply.metrics;
        // A local export/UI failure must not turn an acknowledged stop into
        // a retry or keep the microphone reservation occupied.
        clearStop(turn.message);
        if (reply.probe && turn.probe) {
          try {
            lab.received?.(reply.probe);
          } catch {
            say('השיחה נסגרה; דגימת המעבדה אינה זמינה');
          }
        }
      }
    } catch (error) {
      if (stopping !== turn) return;
      if (turn.detached) {
        clearStop(turn.message);
        return;
      }
      const { reconnect: replace } = /** @type {{reconnect?: boolean}} */ (error);
      turn.phase = replace || turn.attempts >= 2 ? 'reconnect' : 'retry';
      publish({
        busy: false,
        label: turn.phase === 'retry' ? 'נסה שוב לסגור את הדיבור' : 'חדש את חיבור המצלמה',
        recovery: true,
        message: 'המיקרופון נסגר. לא התקבל אישור לעצירת רמקול המצלמה.',
        warning: false,
      });
    }
  }

  /** @param {Turn} turn */
  const turnMetrics = turn => ({
    .../** @type {Partial<SpeechStats>} */ (turn.speaker?.queue.stats() ?? turn.speech ?? {}),
    encoderDropped: turn.encoderDropped,
    captureDropped: turn.captureDropped,
    peakCaptureMs: turn.peakCaptureMs,
    capture: turn.captureSettings,
    microphone: { waiting: turn.waiting, pauses: turn.pauses, opened: turn.captures },
    returnAudio: { ...turn.returnAudio, player: playerAudioState(turn.player) },
  });

  /** @param {Turn} turn */
  function releaseCapture(turn) {
    const { tracks, source } = turn;
    turn.tracks = turn.track = turn.source = undefined;
    tracks?.forEach(track => {
      try {
        track.stop();
      } catch {
        /* already gone */
      }
    });
    try {
      source?.disconnect();
    } catch {
      /* already disposed */
    }
  }

  // Stop feeding one speaker connection. Its lease still has to be closed.
  /** @param {Turn} turn @param {Speaker} speaker */
  function silence(turn, speaker) {
    speaker.closing = true;
    speaker.open = false;
    speaker.cancel.abort();
    clearTimeout(speaker.firstBatch);
    speaker.queue.close();
    turn.speech = speaker.queue.stats();
    try {
      if (speaker.encoder && speaker.encoder.state !== 'closed') speaker.encoder.close();
    } catch {
      /* already disposed */
    }
  }

  function stop(text = '', expected = current) {
    if (!expected || current !== expected) return;
    current = undefined;
    expected.cancel.abort();
    // Stop the actual microphone before touching optional/disposed audio nodes.
    // No local teardown exception may prevent the speaker stop request.
    /** @param {() => void} fn */
    const cleanup = fn => {
      try {
        fn();
      } catch {
        /* resource already disposed */
      }
    };
    releaseCapture(expected);
    clearInterval(expected.checks);
    const { devicesChanged } = expected;
    if (devicesChanged) cleanup(() => navigator.mediaDevices.removeEventListener?.('devicechange', devicesChanged));
    cleanup(() => {
      if (expected.node) expected.node.port.onmessage = null;
    });
    cleanup(() => expected.node?.disconnect());
    cleanup(() => {
      void expected.context?.close().catch(() => {});
    });
    const speaker = expected.speaker;
    if (speaker) silence(expected, speaker);
    lastMetrics = turnMetrics(expected);
    window.removeEventListener('pagehide', loseFocus);
    window.removeEventListener('offline', loseFocus);
    if (expected.listening) cleanup(() => listen(false));
    if (!speaker) {
      coordinator.release(expected.reservation);
      publish({ active: false, label: undefined, recovery: false, message: text, warning: false });
      return;
    }
    const { lease, generation, view, probe } = speaker;
    stopping = {
      lease,
      generation,
      view,
      player: expected.player,
      probe,
      reservation: expected.reservation,
      attempts: 0,
      message: text,
    };
    stopping.confirmed = confirmStop(stopping);
  }
  // The conversation ends when the page is closed or the network is lost, not
  // when the window loses focus or is covered: the person is still talking while
  // they look at something else. Closing it is always one click on the button.
  const loseFocus = () => stop();
  /** @param {Turn} turn */
  const failed = turn => stop('השיחה נותקה', turn);

  // Silence never ends or delays a call: people pause, and some microphones
  // deliver nothing at all between words. The status only says what is heard.
  /** @param {Turn} turn */
  function report(turn) {
    const notice =
      turn.waiting ??
      (!turn.speaker?.open
        ? undefined
        : turn.track?.muted && turn.quietMs >= mutedMs
          ? 'muted'
          : turn.quietMs >= silentMs
            ? 'silent'
            : undefined);
    const text = notice ? notices[notice] : turn.speaker?.open ? 'השיחה פתוחה' : 'מתחבר לרמקול המצלמה…';
    if (turn.shown === text) return;
    turn.shown = text;
    say(text, Boolean(notice));
  }

  /** @param {Turn} turn */
  async function openSpeaker(turn) {
    const { format: encoderFormat, frameDuration, frameMs } = turn;
    const queue = speechQueue(
      packets => {
        clearTimeout(speaker.firstBatch);
        return command(speaker, 'frames', packets);
      },
      () => {
        if (!speaker.closing) failed(turn);
      },
      undefined,
      frameMs,
    );
    /** @type {Speaker} */
    const speaker = {
      view: turn.view,
      pcma: turn.pcma,
      probe: turn.probe,
      lease: crypto.randomUUID(),
      generation: ++generation,
      cancel: new AbortController(),
      queue,
    };
    turn.speaker = speaker;
    turn.probe = undefined;
    report(turn);
    try {
      if (!turn.pcma) {
        speaker.encoder = new AudioEncoder({
          output(chunk) {
            if (!speaker.open) return;
            const data = new Uint8Array(chunk.byteLength);
            if (data.length > 640 || chunk.duration !== frameDuration) {
              failed(turn);
              return;
            }
            chunk.copyTo(data);
            // Preserve the age of captured speech across encoder and HTTP queues.
            const age = Math.max(
              0,
              (contextOf(turn).currentTime - (chunk.timestamp + chunk.duration) / 1000000) * 1000,
            );
            queue.push(btoa(String.fromCharCode(...data)), age);
          },
          error: () => {
            if (!speaker.closing) failed(turn);
          },
        });
        speaker.encoder.configure(encoderFormat);
      }
      turn.returnAudio.beforeSpeaker = playerAudioState(turn.player);
      const reply = await command(speaker, 'start');
      if (speaker.closing) return;
      turn.returnAudio.start = reply.metrics;
      speaker.open = true;
      speaker.firstBatch = setTimeout(() => failed(turn), 1000);
      report(turn);
    } catch {
      if (!speaker.closing) stop('פתיחת השיחה נכשלה', turn);
    }
  }

  // Without a microphone there are no frames, and the camera closes a speaker that
  // receives none. Its lease is closed properly and a new one follows the microphone.
  /** @param {Turn} turn */
  async function closeSpeaker(turn) {
    const { speaker } = turn;
    if (!speaker || speaker.closing) return;
    turn.pauses++;
    silence(turn, speaker);
    try {
      await command(speaker, 'stop');
    } catch {
      failed(turn);
      return;
    } // the ordinary stop confirms the same lease again
    if (current !== turn) return;
    turn.speaker = undefined;
    if (!turn.waiting) void openSpeaker(turn);
  }

  /** @param {Turn} turn @param {CaptureProblem} reason */
  function waitForMicrophone(turn, reason) {
    if (!turn.waiting) turn.waitedMs = turn.captureMs = 0;
    turn.waiting = reason;
    report(turn);
    void closeSpeaker(turn);
  }

  /** @param {Turn} turn @param {Float32Array} samples */
  function hear(turn, samples) {
    const peak = peakOf(samples);
    if (peak > (turn.track?.muted ? unmutedPeak : silentPeak)) {
      turn.quietMs = 0;
      turn.renewed = false;
      report(turn);
    }
    if (peak <= silentPeak)
      for (let i = 0; i < samples.length; i++) samples[i] = backgroundLevel * (2 * Math.random() - 1);
  }

  /** @param {Turn} turn */
  function checkMicrophone(turn) {
    if (current !== turn || turn.capturing) return;
    if (!turn.waiting) {
      turn.quietMs += checkMs;
      report(turn);
      // Some computers bring the sound back only to a newly opened stream.
      if (turn.quietMs >= silentMs && !turn.renewed) {
        turn.renewed = true;
        void reopenCapture(turn);
      }
      return;
    }
    turn.waitedMs += checkMs;
    turn.captureMs += checkMs;
    if (turn.waitedMs >= waitLimitMs) stop('השיחה נסגרה כי לא נמצא מיקרופון פעיל', turn);
    else if (turn.captureMs >= reopenMs) {
      turn.captureMs = 0;
      void reopenCapture(turn);
    }
  }

  /** @param {Turn} turn */
  async function reopenCapture(turn, expected = false) {
    if ((!expected && !(await mayReopen())) || current !== turn || turn.capturing) return;
    try {
      await openCapture(turn);
    } catch (error) {
      // A working call keeps the stream it already has.
      if (turn.waiting) stop(captureFailure(/** @type {Error} */ (error)), turn);
    }
  }

  // The previous stream keeps feeding the call until its replacement is connected.
  /** @param {Turn} turn */
  async function openCapture(turn) {
    turn.capturing = true;
    /** @type {MediaStreamTrack[] | undefined} */
    let tracks;
    try {
      const capture = await navigator.mediaDevices.getUserMedia(captureOptions);
      tracks = capture.getTracks();
      if (turn.cancel.signal.aborted) {
        tracks.forEach(track => track.stop());
        return;
      }
      const source = contextOf(turn).createMediaStreamSource(capture);
      if (turn.node) source.connect(turn.node);
      releaseCapture(turn);
      Object.assign(turn, { tracks, source, waiting: undefined });
      turn.captures++;
      const track = (turn.track = tracks.find(item => item.kind === 'audio') ?? tracks[0]);
      if (!track) throw new Error('missing microphone track');
      const settings = track.getSettings?.() ?? {};
      turn.captureSettings = Object.fromEntries(
        /** @type {const} */ (['echoCancellation', 'noiseSuppression', 'autoGainControl', 'channelCount', 'sampleRate'])
          .filter(key => typeof settings[key] === 'boolean' || typeof settings[key] === 'number')
          .map(key => [key, settings[key]]),
      );
      track.addEventListener(
        'ended',
        () => {
          if (current !== turn || turn.track !== track) return;
          releaseCapture(turn);
          waitForMicrophone(turn, 'missing');
          void reopenCapture(turn); // another microphone may already be the default
        },
        { once: true },
      );
      if (turn.node && !turn.speaker) void openSpeaker(turn);
    } catch (error) {
      if (turn.tracks !== tracks) tracks?.forEach(track => track.stop());
      if (turn.cancel.signal.aborted) return;
      const reason = captureProblems[/** @type {Error} */ (error).name];
      if (!reason) throw error;
      if (!turn.track) waitForMicrophone(turn, reason);
    } finally {
      turn.captureMs = 0;
      turn.capturing = false;
    }
  }

  async function start() {
    if (current || stopping || !allowed() || document.hidden || !supportsLiveTalk(camera.features)) return;
    const pcma = camera.features?.talkPCMA === true;
    const encoderFormat = camera.features?.talkWideband ? widebandFormat : format;
    const sampleRate = pcma ? 8000 : encoderFormat.sampleRate;
    const frameDuration = pcma ? 40000 : encoderFormat.opus.frameDuration;
    const frameMs = frameDuration / 1000;
    const samplesPerFrame = (sampleRate * frameMs) / 1000;
    /** @type {Turn} */
    const turn = {
      view: camera.owner,
      player: camera.player ?? undefined,
      pcma,
      format: encoderFormat,
      frameDuration,
      frameMs,
      cancel: new AbortController(),
      nextSequence: 0,
      captureDropped: 0,
      peakCaptureMs: 0,
      encoderDropped: 0,
      quietMs: 0,
      captureMs: 0,
      waitedMs: 0,
      pauses: 0,
      captures: 0,
      reservation: {},
      returnAudio: {},
    };
    if (!coordinator.acquire(turn.reservation)) {
      say('יש לסיים את השיחה הקודמת תחילה');
      return;
    }
    current = turn;
    window.addEventListener('pagehide', loseFocus);
    window.addEventListener('offline', loseFocus);
    publish({
      active: true,
      label: 'סגור דיבור דו־צדדי',
      recovery: false,
      message: 'פותח מיקרופון…',
      warning: false,
    });
    try {
      // Enable return audio in the original click activation, not after the
      // permission prompt or speaker ACK. Restore preferences on every exit.
      turn.listening = true;
      listen(true);
      if (turn.cancel.signal.aborted) return;
      turn.player?.resume?.();
      turn.returnAudio = { beforeStart: playerAudioState(turn.player) };
      // Resume during the button activation so it still works after a permission prompt.
      const context = new AudioContext({ sampleRate });
      turn.context = context;
      const resume = context.resume();
      void resume.catch(() => {});
      if (!pcma && !(await AudioEncoder.isConfigSupported(encoderFormat)).supported)
        throw new Error('unsupported audio');
      if (turn.cancel.signal.aborted) return;
      await openCapture(turn);
      if (turn.cancel.signal.aborted) return;
      await resume;
      await context.audioWorklet.addModule(worklet);
      if (turn.cancel.signal.aborted) return;
      if (context.sampleRate !== sampleRate) throw new Error('unexpected capture sample rate');
      const probe = lab.consume?.();
      turn.probe = probe && (pcma || encoderFormat === widebandFormat ? frameMs : probe);
      const node = new AudioWorkletNode(context, 'homehub-talk-capture', {
        channelCount: 1,
        channelCountMode: 'explicit',
        numberOfInputs: 1,
        numberOfOutputs: 0,
        processorOptions: { samplesPerFrame },
      });
      turn.node = node;
      node.addEventListener('processorerror', () => failed(turn), { once: true });
      node.port.onmessage = ({ data }) => {
        if (turn.cancel.signal.aborted) return;
        /** @type {AudioData | undefined} */
        let frame;
        try {
          /** @type {{samples: Float32Array<ArrayBuffer>, sequence: number, startFrame: number}} */
          const { samples, sequence, startFrame } = data;
          // Return one credit even when the frame is too old to be useful.
          node.port.postMessage({ ack: sequence });
          turn.captureDropped += Math.max(0, sequence - turn.nextSequence);
          turn.nextSequence = sequence + 1;
          const age = Math.max(0, (context.currentTime - (startFrame + samplesPerFrame) / sampleRate) * 1000);
          turn.peakCaptureMs = Math.max(turn.peakCaptureMs, Math.round(age));
          hear(turn, samples);
          const { speaker } = turn;
          if (!speaker?.open) return;
          if (age >= maximumQueuedMs) {
            turn.captureDropped++;
            return;
          }
          if (pcma) {
            speaker.queue.push(btoa(String.fromCharCode(...encodeALaw(samples))), age);
            return;
          }
          const { encoder } = speaker;
          if (!encoder || encoder.encodeQueueSize >= 4) {
            turn.encoderDropped++;
            return;
          }
          const timestamp = Math.round((startFrame * 1000000) / sampleRate);
          frame = new AudioData({
            data: samples,
            format: 'f32',
            sampleRate,
            numberOfChannels: 1,
            numberOfFrames: samplesPerFrame,
            timestamp,
          });
          encoder.encode(frame);
        } catch {
          failed(turn);
        } finally {
          frame?.close();
        }
      };
      turn.checks = setInterval(checkMicrophone, checkMs, turn);
      // A microphone that was plugged in or switched on appears as a new device.
      turn.devicesChanged = () => {
        if (turn.waiting || turn.quietMs >= mutedMs) void reopenCapture(turn, Boolean(turn.waiting));
      };
      navigator.mediaDevices.addEventListener?.('devicechange', turn.devicesChanged);
      turn.source?.connect(node);
      if (turn.track) void openSpeaker(turn);
    } catch (error) {
      stop(captureFailure(/** @type {Error} */ (error)), turn);
    }
  }

  return {
    /** The person pressed the talk button: a conversation opens, closes, or its closing is tried again. */
    press() {
      if (current) stop();
      else if (stopping?.phase === 'retry') stopping.confirmed = confirmStop(stopping);
      else if (stopping?.phase === 'reconnect') reconnect();
      else if (!stopping && allowed() && !prepare()) void start();
    },
    stop,
    active: () => current !== undefined,
    async stopAndConfirm() {
      stop();
      await stopping?.confirmed;
      return !stopping;
    },
    /** @param {Player | undefined} player */
    playerClosed(player) {
      // The speaker belongs to the viewing connection and closes with it, even if
      // the reply is lost: the worker stops a speaker that receives no frames.
      // The person closed the picture, so there is nothing left to report or retry.
      if (!stopping || !player || stopping.player !== player) return;
      stopping.detached = true;
      if (stopping.phase === 'closing') say(stopping.message);
      else clearStop(stopping.message);
    },
    /** @param {Player | undefined} player */
    playing(player) {
      // The server cannot open a new native player until the old worker releases its lease.
      if (stopping && player && player !== stopping.player)
        clearStop(stopping.detached ? stopping.message : 'חיבור המצלמה חודש. אפשר לפתוח דיבור מחדש.');
    },
    metrics() {
      return current ? turnMetrics(current) : lastMetrics;
    },
  };
}

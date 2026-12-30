import { captureFailure, cleanup, createMicrophone, encodeALaw } from './talk-microphone.js';
import { talkRequests } from './talk-lease.js';
import { encoded, maximumQueuedMs, speechQueue, speechShape } from './talk-speech.js';

/**
 * @typedef {import('./talk-lease.js').Lease} Lease
 * @typedef {{video?: HTMLVideoElement, metrics?: {mimeType?: unknown} | undefined, resume?: () => unknown}} Player
 * @typedef {ReturnType<ReturnType<typeof speechQueue>['stats']>} SpeechStats
 * @typedef {Lease & {
 *   pcma: boolean, cancel: AbortController, queue: ReturnType<typeof speechQueue>, encoder?: AudioEncoder,
 *   open?: boolean, closing?: boolean, firstBatch?: ReturnType<typeof setTimeout>
 * }} Speaker
 * @typedef {Lease & {
 *   player: Player | undefined, reservation: object, attempts: number, message: string,
 *   phase?: 'closing' | 'retry' | 'reconnect', detached?: boolean, confirmed?: Promise<void>
 * }} Stopping
 * @typedef {{
 *   view: string | undefined, player: Player | undefined, shape: ReturnType<typeof speechShape>,
 *   cancel: AbortController, microphone: ReturnType<typeof createMicrophone>, staleFrames: number,
 *   encoderDropped: number, pauses: number, reservation: object,
 *   returnAudio: {beforeStart?: unknown, beforeSpeaker?: unknown, start?: unknown},
 *   speaker?: Speaker | undefined, speech?: SpeechStats, probe?: number | undefined, probed?: boolean,
 *   shown?: string, listening?: boolean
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
  const command = talkRequests(request, address);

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
  const turnMetrics = turn => {
    const { dropped, peakCaptureMs, settings, waiting, opened } = turn.microphone.stats();
    return {
      .../** @type {Partial<SpeechStats>} */ (turn.speaker?.queue.stats() ?? turn.speech ?? {}),
      encoderDropped: turn.encoderDropped,
      captureDropped: dropped + turn.staleFrames,
      peakCaptureMs,
      capture: settings,
      microphone: { waiting, pauses: turn.pauses, opened },
      returnAudio: { ...turn.returnAudio, player: playerAudioState(turn.player) },
    };
  };

  // Stop feeding one speaker connection. Its lease still has to be closed.
  /** @param {Turn} turn @param {Speaker} speaker */
  function silence(turn, speaker) {
    speaker.closing = true;
    speaker.open = false;
    speaker.cancel.abort();
    clearTimeout(speaker.firstBatch);
    speaker.queue.close();
    turn.speech = speaker.queue.stats();
    cleanup(() => {
      if (speaker.encoder && speaker.encoder.state !== 'closed') speaker.encoder.close();
    });
  }

  function stop(text = '', expected = current) {
    if (!expected || current !== expected) return;
    current = undefined;
    expected.cancel.abort();
    // The microphone closes before anything else, and no failure here may
    // prevent the speaker stop request.
    expected.microphone.close();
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

  /** @param {Turn} turn */
  function report(turn) {
    const open = turn.speaker?.open === true;
    const notice = turn.microphone.notice(open);
    const text = notice ?? (open ? 'השיחה פתוחה' : 'מתחבר לרמקול המצלמה…');
    if (turn.shown === text) return;
    turn.shown = text;
    say(text, notice !== undefined);
  }

  /** @param {Turn} turn */
  async function openSpeaker(turn) {
    const { pcma, encoder, frameDuration, frameMs } = turn.shape;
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
      pcma,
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
      if (!pcma) {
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
            queue.push(encoded(data), turn.microphone.age((chunk.timestamp + chunk.duration) / 1000000));
          },
          error: () => {
            if (!speaker.closing) failed(turn);
          },
        });
        speaker.encoder.configure(encoder);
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
    if (!turn.microphone.waiting()) void openSpeaker(turn);
  }

  /** @param {Turn} turn @param {Float32Array<ArrayBuffer>} samples @param {number} startFrame @param {number} age */
  function speak(turn, samples, startFrame, age) {
    const { speaker, shape } = turn;
    if (!speaker?.open) return;
    if (age >= maximumQueuedMs) {
      turn.staleFrames++;
      return;
    }
    if (shape.pcma) {
      speaker.queue.push(encoded(encodeALaw(samples)), age);
      return;
    }
    const { encoder } = speaker;
    if (!encoder || encoder.encodeQueueSize >= 4) {
      turn.encoderDropped++;
      return;
    }
    const frame = new AudioData({
      data: samples,
      format: 'f32',
      sampleRate: shape.sampleRate,
      numberOfChannels: 1,
      numberOfFrames: shape.samplesPerFrame,
      timestamp: Math.round((startFrame * 1000000) / shape.sampleRate),
    });
    try {
      encoder.encode(frame);
    } finally {
      frame.close();
    }
  }

  async function start() {
    if (current || stopping || !allowed() || document.hidden || !supportsLiveTalk(camera.features)) return;
    const shape = speechShape(camera.features);
    const cancel = new AbortController();
    /** @type {Turn} */
    const turn = {
      view: camera.owner,
      player: camera.player ?? undefined,
      shape,
      cancel,
      microphone: createMicrophone({
        shape: shape.pcma ? { ...shape, encoder: undefined } : shape,
        worklet,
        signal: cancel.signal,
        frame: (samples, startFrame, age) => speak(turn, samples, startFrame, age),
        changed: () => report(turn),
        ready: () => {
          if (turn.speaker) return;
          if (!turn.probed) {
            turn.probed = true;
            const probe = lab.consume?.();
            turn.probe = probe && shape.probeMs(probe);
          }
          void openSpeaker(turn);
        },
        lost: () => void closeSpeaker(turn),
        failed: () => failed(turn),
        ended: text => stop(text, turn),
      }),
      staleFrames: 0,
      encoderDropped: 0,
      pauses: 0,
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
      await turn.microphone.open();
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

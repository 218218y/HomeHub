// The recording player: the picture, what its buttons do, and moving to a chosen moment. Reading from the camera,
// recovery and recording are parts of their own, joined here around one state. The page draws the buttons and texts.
import { archiveSeekOffset } from './archive-scan-buffer.js';
import { archiveSocketFetch } from './archive-socket.js';
import { attachZoom } from './video-zoom.js';
import { archiveCapture } from './recording-capture.js';
import { bindPlayerEvents } from './recording-events.js';
import { playerPicture } from './recording-picture.js';
import { playbackControls } from './recording-playback.js';
import { playbackRecovery } from './recording-recovery.js';
import { playerSeek } from './recording-seek.js';
import { recordingSource } from './recording-source.js';
import { playerState } from './recording-state.js';

/** @typedef {import('./recording-state.js').Batch} Batch */

/** @param {import('./recording-parts.js').ShowPlayer} show @returns {import('./recording-parts.js').PlayerStatus} */
function playerStatus(show) {
  let text = '';
  return {
    get text() {
      return text;
    },
    set text(message) {
      text = message;
      show({ message });
    },
  };
}

/**
 * @param {{
 *   screen: HTMLElement, show: import('./recording-parts.js').ShowPlayer, recordAudio?: (() => boolean) | undefined,
 *   mount?: string,
 *   onSeek: (at: number, options?: {sameMoment?: boolean}) => void,
 *   onPosition?: (at: number) => void, onStopped?: () => void, onFrame?: () => void,
 *   onEnded?: (boundary: import('./archive-coverage.js').Boundary) => boolean,
 *   onReady?: (() => void) | undefined, onFailure?: (message: string | null) => void,
 *   onReadStalled?: (at: number, options: {timedOut: boolean}) => boolean, onTogglePlayback?: (() => void) | undefined,
 *   onChooseSpeed?: (() => void) | undefined,
 *   signal?: AbortSignal, fetcher?: import('./recording-source.js').ReadRecording, firstFrameDeadlineMs?: number
 * }} options `screen` has the video. With `recordAudio`, what is watched can be recorded, with sound when it says so.
 */
export function recordingPlayer({
  screen,
  show,
  recordAudio,
  mount = '',
  onSeek,
  onPosition = () => {},
  onEnded = () => false,
  onStopped = () => {},
  onFrame = () => {},
  onReady = () => {},
  onFailure = () => {},
  onReadStalled = () => false,
  onTogglePlayback = undefined,
  onChooseSpeed = undefined,
  signal,
  fetcher = archiveSocketFetch(mount),
  firstFrameDeadlineMs = 18000,
}) {
  const lifetime = new AbortController();
  const state = playerState();
  const status = playerStatus(show);
  const video = /** @type {HTMLVideoElement} */ (screen.querySelector('video'));
  const zoom = attachZoom(screen, video, () => !video.hidden && video.videoWidth > 0, lifetime.signal);
  const capture = archiveCapture({ state, show, recordAudio, mount, signal: lifetime.signal });
  // The parts call each other, so they share one object and each adds what it offers.
  const player = /** @type {import('./recording-parts.js').Player} */ ({
    state,
    video,
    show,
    status,
    capture,
    firstFrameDeadlineMs,
    lifetime,
    prepareSeek,
    onSeek,
    onPosition,
    onEnded,
    onStopped,
    onFrame,
    onReady,
    onFailure,
    onReadStalled,
    onTogglePlayback,
    onChooseSpeed,
  });
  player.recovery = playbackRecovery({
    state,
    video,
    status,
    capture,
    firstFrameDeadlineMs,
    renderIntent: () => player.renderIntent(),
    pauseVideo: () => player.pauseVideo(),
    playVideo: () => player.playVideo(),
    recoverRead: (controller, at, reason) => player.recoverRead(controller, at, reason),
    playbackDiagnostic: (reason, detail) => player.playbackDiagnostic(reason, detail),
  });
  Object.assign(player, playbackControls(player), playerPicture(player), playerSeek(player));
  const { resumeFilledGap, interruptDecoderRecovery } = player.recovery;
  const { renderIntent, syncSound, setSpeed, chosenRate, setPlaybackRate, pauseVideo, playVideo, currentOffset } =
    player;
  const read = recordingSource({
    ...player,
    fetcher,
    resumeRead: at => onReadStalled(at, { timedOut: false }),
  });

  function reset(keepZoom = false, keepFrame = false) {
    if (!keepFrame) {
      state.heldFrame?.remove();
      state.heldFrame = undefined;
    }
    if (state.request && !state.clientRate) {
      state.sessionSpent ||=
        Math.max(1, chosenRate()) !== state.requestedSpeed || (state.requestedSpeed > 1 && !state.streamFinished);
    }
    capture.retire();
    state.captureHint = undefined;
    capture.render();
    clearTimeout(state.waitingTimer);
    clearTimeout(state.firstFrameTimer);
    clearTimeout(state.decoderRecovery?.timer);
    state.request?.abort();
    state.request = state.clip = state.pendingSeek = state.completed = undefined;
    state.streamFinished =
      state.interrupted =
      state.rejectedSeek =
      state.absoluteMediaClock =
      state.clientRate =
      state.scanRefilling =
        false;
    state.retryAt =
      state.sourceGap =
      state.decoderRecovery =
      state.lastPresented =
      state.lastAutomaticRecovery =
        undefined;
    state.mediaSpeed = state.requestedSpeed = 1;
    state.readyToPlay = false;
    state.reportedReady = false;
    state.wantsPlay = true;
    pauseVideo();
    video.hidden = true;
    if (video.hasAttribute('src') || video.srcObject) {
      video.srcObject = null;
      video.removeAttribute('src');
      video.load();
    }
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = undefined;
    const held = state.heldFrame !== undefined;
    if (!keepZoom) zoom.reset();
    else if (!held) zoom.release();
    show({ placeholder: !held, prompt: undefined, controls: held });
    renderIntent();
    status.text = '';
  }

  /** @param {boolean} [sameMoment] The new read shows the moment that is already on the screen. */
  function prepareSeek(sameMoment = false) {
    const intent = video.ended || state.wantsPlay;
    if (sameMoment) player.holdFrame();
    reset(true, sameMoment);
    state.wantsPlay = intent;
    show({ prompt: 'טוען את נקודת הזמן שנבחרה…' });
  }

  /**
   * @param {Batch} next
   * @param {string} path
   * @param {number} [offset]
   * @param {false | (() => Promise<string | undefined>)} [reopen]
   * @param {string} [captureCamera]
   */
  async function play(next, path, offset = 0, reopen, captureCamera, { nearestFrame = false } = {}) {
    if (lifetime.signal.aborted) return;
    const intent = video.ended || state.wantsPlay;
    reset(true, true);
    const controller = (state.request = new AbortController());
    state.sessionSpent = false;
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) {
          capture.interrupt();
          if (state.sourceGap) state.sourceGap.interrupted = true;
          if (state.decoderRecovery) {
            state.wantsPlay = false;
            interruptDecoderRecovery();
            renderIntent();
          }
        } else resumeFilledGap();
      },
      { signal: controller.signal },
    );
    state.clip = next;
    offset = archiveSeekOffset(offset, next.duration);
    state.pendingSeek = offset;
    state.startNearby = nearestFrame;
    state.startOffset = 0;
    state.wantsPlay = intent;
    player.waitForFirstFrame(controller, next.start + offset);
    controller.signal.addEventListener(
      'abort',
      () => {
        if (state.request === controller) clearTimeout(state.firstFrameTimer);
      },
      { once: true },
    );
    renderIntent();
    const url = new URL(path, location.href);
    state.continuous = url.searchParams.get('continuous') === '1';
    show({ fast: state.continuous });
    setSpeed(chosenRate());
    const framesReported = typeof video.requestVideoFrameCallback === 'function';
    if (captureCamera)
      state.captureHint = framesReported ? 'ממתין לתמונה מההקלטה' : 'הדפדפן אינו מספק אישור הצגת תמונה';
    capture.render();
    syncSound();
    state.requestedSpeed = Math.max(1, state.speed);
    if (state.requestedSpeed > 1) url.searchParams.set('speed', String(state.requestedSpeed));
    url.searchParams.set('stream', '1');
    url.searchParams.set('receipt', '1');
    if (offset > 0) url.searchParams.set('offset', String(Math.round(offset * 1000)));
    status.text = 'טוען הקלטה מהכרטיס…';
    show({ prompt: 'טוען את נקודת הזמן שנבחרה…', controls: true });
    player.update();
    await read({ next, url, offset, reopen, captureCamera, framesReported, controller });
  }

  const controls = bindPlayerEvents(player);

  function dispose() {
    if (lifetime.signal.aborted) return;
    reset();
    lifetime.abort();
    capture.suspend();
    signal?.removeEventListener('abort', dispose);
  }
  if (signal?.aborted) dispose();
  else signal?.addEventListener('abort', dispose, { once: true });
  return {
    controls,
    resumePlayback: playVideo,
    play,
    prepareSeek,
    reset,
    seekBuffered: player.seekBuffered,
    catchUp: player.catchUp,
    dispose,
    setZoomMode: zoom.setMode,
    /** @param {boolean} value */
    hold(value) {
      if (state.held === value) return;
      state.held = value;
      if (state.held) pauseVideo();
      else playVideo();
    },
    /** @param {boolean} value */
    set sharedClock(value) {
      state.sharedClock = value;
    },
    /** The speed of continuous viewing. A single clip keeps its own.
     * @param {number} rate @returns Whether the camera is read again for it. */
    follow(rate) {
      if (state.continuous) return player.chooseSpeed(rate);
      state.continuousRate = rate;
      return false;
    },
    /** @param {boolean | undefined} value */
    set sharedPlaying(value) {
      state.sharedPlaying = value;
      renderIntent();
    },
    get rates() {
      return { continuous: state.continuousRate, clip: state.clipRate };
    },
    set rates(value) {
      state.continuousRate = value.continuous;
      state.clipRate = value.clip;
      setSpeed(chosenRate());
      syncSound();
      setPlaybackRate();
    },
    releaseRead() {
      state.request?.abort();
    },
    /** Lets the play button try again when opening a read failed.
     * @param {number} at */
    offerRetry(at) {
      if (state.clip) return;
      state.retryAt = at;
      state.wantsPlay = false;
      renderIntent();
      show({ controls: true });
    },
    /** Whether the next read needs a new session, as the last one ended. */
    get sessionSpent() {
      return state.sessionSpent;
    },
    get presentedInstant() {
      return state.lastPresented;
    },
    get reading() {
      return Boolean(state.request && !state.request.signal.aborted && !state.streamFinished);
    },
    get intent() {
      return state.wantsPlay;
    },
    set intent(value) {
      state.wantsPlay = value;
      if (!state.wantsPlay) {
        interruptDecoderRecovery();
        pauseVideo();
      }
      renderIntent();
    },
    get sound() {
      return { enabled: state.soundOn, volume: video.volume };
    },
    set sound({ enabled, volume: level }) {
      state.soundOn = enabled;
      state.autoplayMuted = false;
      controls.setVolume(level);
      syncSound();
    },
    get instant() {
      return state.clip ? state.clip.start + currentOffset() : undefined;
    },
  };
}

// The recording player: the picture, its controls, and moving to a chosen moment. Reading from the camera, recovery
// and recording are parts of their own, joined here around one state.
import { archiveSeekOffset } from './archive-scan-buffer.js';
import { attachZoom } from './video-zoom.js';
import { archiveCapture } from './recording-capture.js';
import { bindPlayerEvents } from './recording-events.js';
import { playerPicture } from './recording-picture.js';
import { playbackControls } from './recording-playback.js';
import { playbackRecovery } from './recording-recovery.js';
import { playerSeek } from './recording-seek.js';
import { recordingSource } from './recording-source.js';
import { playbackSpeed } from './recording-speed.js';
import { playerState } from './recording-state.js';

/** @typedef {import('./recording-state.js').Batch} Batch */

/** @param {HTMLElement} screen @param {HTMLElement} controls @param {HTMLElement} status */
function playerElements(screen, controls, status) {
  const video = /** @type {HTMLVideoElement} */ (screen.querySelector('video'));
  const placeholder = /** @type {HTMLElement} */ (screen.querySelector('.archive-placeholder'));
  const prompt = /** @type {HTMLElement} */ (placeholder.querySelector('p'));
  const playPause = /** @type {HTMLButtonElement} */ (controls.querySelector('.recording-play'));
  const recoveryButton = document.createElement('button');
  recoveryButton.type = 'button';
  recoveryButton.className = 'button archive-recovery';
  recoveryButton.hidden = true;
  status.after(recoveryButton);
  const sound = /** @type {HTMLButtonElement} */ (controls.querySelector('.recording-audio'));
  const volume = /** @type {HTMLInputElement} */ (controls.querySelector('.recording-volume'));
  return { video, placeholder, prompt, playPause, recoveryButton, sound, volume };
}

/**
 * @param {{
 *   screen: HTMLElement, controls: HTMLElement, status: HTMLElement,
 *   onSeek: (at: number, options?: {sameMoment?: boolean}) => void,
 *   onPosition?: (at: number) => void, onStopped?: () => void, onFrame?: () => void,
 *   onEnded?: (boundary: import('./archive-coverage.js').Boundary) => boolean,
 *   onReady?: (() => void) | undefined, onFailure?: (message: string | null) => void,
 *   onReadStalled?: (at: number, options: {timedOut: boolean}) => boolean, onTogglePlayback?: (() => void) | undefined,
 *   signal?: AbortSignal, iconBase?: string, iconAsset?: string, fetcher?: typeof fetch,
 *   firstFrameDeadlineMs?: number
 * }} options
 */
export function recordingPlayer({
  screen,
  controls,
  status,
  onSeek,
  onPosition = () => {},
  onEnded = () => false,
  onStopped = () => {},
  onFrame = () => {},
  onReady = () => {},
  onFailure = () => {},
  onReadStalled = () => false,
  onTogglePlayback = undefined,
  signal,
  iconBase = '',
  iconAsset = iconBase + '/assets/icons.svg',
  fetcher = fetch,
  firstFrameDeadlineMs = 18000,
}) {
  const lifetime = new AbortController();
  const state = playerState();
  /**
   * @template {keyof HTMLElementEventMap} T
   * @param {HTMLElement} target
   * @param {T} name
   * @param {(event: HTMLElementEventMap[T]) => void} listener
   */
  const listen = (target, name, listener) => target.addEventListener(name, listener, { signal: lifetime.signal });
  const { video, placeholder, prompt, playPause, recoveryButton, sound, volume } = playerElements(
    screen,
    controls,
    status,
  );
  const speed = playbackSpeed(controls, () => player.changeSpeed(), lifetime.signal);
  listen(volume, 'input', () => {
    video.volume = Number(volume.value) / 100;
  });
  const zoom = attachZoom(screen, video, () => !video.hidden && video.videoWidth > 0, lifetime.signal);
  const initialPrompt = prompt.textContent;
  const capture = archiveCapture({ state, screen, controls, speed, signal: lifetime.signal });
  // The parts call each other, so they share one object and each adds what it offers.
  const player = /** @type {import('./recording-parts.js').Player} */ ({
    state,
    video,
    status,
    prompt,
    placeholder,
    controls,
    speed,
    sound,
    volume,
    playPause,
    recoveryButton,
    capture,
    iconAsset,
    firstFrameDeadlineMs,
    lifetime,
    listen,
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
  });
  player.recovery = playbackRecovery({
    state,
    video,
    status,
    speed,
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
  const { renderIntent, syncSound, setPlaybackRate, pauseVideo, playVideo, currentOffset } = player;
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
    if (!state.heldFrame) speed.close();
    if (state.request && !state.clientRate) {
      const rate = state.sharedRate ? 1 : state.continuous ? state.continuousRate : state.clipRate;
      state.sessionSpent ||=
        Math.max(1, rate) !== state.requestedSpeed || (state.requestedSpeed > 1 && !state.streamFinished);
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
    if (!keepZoom) zoom.reset();
    placeholder.hidden = state.heldFrame !== undefined;
    prompt.textContent = initialPrompt;
    controls.hidden = state.heldFrame === undefined;
    renderIntent();
    status.textContent = '';
  }

  /** @param {boolean} [sameMoment] The new read shows the moment that is already on the screen. */
  function prepareSeek(sameMoment = false) {
    const intent = video.ended || state.wantsPlay;
    if (sameMoment) player.holdFrame();
    reset(true, sameMoment);
    state.wantsPlay = intent;
    prompt.textContent = 'טוען את נקודת הזמן שנבחרה…';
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
          capture.retire();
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
    speed.allowFast(state.continuous);
    speed.value = String(state.sharedRate ? 1 : state.continuous ? state.continuousRate : state.clipRate);
    const framesReported = typeof video.requestVideoFrameCallback === 'function';
    if (captureCamera)
      state.captureHint = framesReported ? 'ממתין לתמונה מההקלטה' : 'הדפדפן אינו מספק אישור הצגת תמונה';
    capture.render();
    syncSound();
    state.requestedSpeed = Math.max(1, Number(speed.value));
    if (state.requestedSpeed > 1) url.searchParams.set('speed', String(state.requestedSpeed));
    url.searchParams.set('stream', '1');
    url.searchParams.set('receipt', '1');
    if (offset > 0) url.searchParams.set('offset', String(Math.round(offset * 1000)));
    status.textContent = 'טוען הקלטה מהכרטיס…';
    prompt.textContent = 'טוען את נקודת הזמן שנבחרה…';
    controls.hidden = false;
    player.update();
    await read({ next, url, offset, reopen, captureCamera, framesReported, controller });
  }

  bindPlayerEvents(player);

  function dispose() {
    if (lifetime.signal.aborted) return;
    reset();
    lifetime.abort();
    capture.suspend();
    recoveryButton.remove();
    signal?.removeEventListener('abort', dispose);
  }
  if (signal?.aborted) dispose();
  else signal?.addEventListener('abort', dispose, { once: true });
  return {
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
    set sharedRate(value) {
      state.sharedRate = value;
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
      speed.value = String(state.continuous ? state.continuousRate : state.clipRate);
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
      controls.hidden = false;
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
      video.volume = level;
      volume.value = String(Math.round(level * 100));
      syncSound();
    },
    get instant() {
      return state.clip ? state.clip.start + currentOffset() : undefined;
    },
  };
}

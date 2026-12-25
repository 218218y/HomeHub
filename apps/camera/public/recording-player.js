// The recording player: the picture, its controls, and moving to a chosen moment. Reading from the camera, recovery
// and recording are parts of their own, joined here around one state.
import { cameraErrors } from './camera-http.js';
import { boundaryTolerance } from './archive-window.js';
import { needsArchiveRead, scanBufferDecision, scanPace, archiveSeekOffset } from './archive-scan-buffer.js';
import { attachZoom } from './video-zoom.js';
import { archiveCapture } from './recording-capture.js';
import { playbackRecovery } from './recording-recovery.js';
import { recordingSource } from './recording-source.js';
import { playbackSpeed } from './recording-speed.js';
import { playerState, waitingMessage } from './recording-state.js';

/** @typedef {import('./recording-state.js').Batch} Batch */

const boundaryFrameLookback = 0.25; // A final frame precedes the exclusive source end.
// Cameras send recordings at their natural rate and go silent for up to a second
// and a half between files. Playing slightly slower until this much is buffered
// lets the picture continue through that silence.
const reserveRate = 0.94;
const reserveLow = 1.2;
const reserveFull = 2;
const keyframeLeadSeconds = 4.5; // The longest measured keyframe group, with its seek margin.
const sparseLeadSeconds = 17.5; // At 16× some cameras send one keyframe of every four.
const heldFrameWidth = 1920;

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
  const speed = playbackSpeed(controls, changeSpeed, lifetime.signal);
  const volume = /** @type {HTMLInputElement} */ (controls.querySelector('.recording-volume'));
  listen(volume, 'input', () => {
    video.volume = Number(volume.value) / 100;
  });
  const zoom = attachZoom(screen, video, () => !video.hidden && video.videoWidth > 0, lifetime.signal);
  const scanMessage = 'מכין רצף לצפייה מהירה…';
  const slowScanMessage = 'מאגר הצפייה המהירה התרוקן. הצפייה תימשך כשהמאגר יספיק.';
  const initialPrompt = prompt.textContent;

  const capture = archiveCapture({ state, screen, controls, speed, signal: lifetime.signal });
  const recovery = playbackRecovery({
    state,
    video,
    status,
    speed,
    capture,
    firstFrameDeadlineMs,
    renderIntent,
    pauseVideo,
    playVideo,
    recoverRead,
    playbackDiagnostic,
  });
  const {
    showBufferedGap,
    resumeFilledGap,
    refreshDecoderRecovery,
    interruptDecoderRecovery,
    invalidatePresentedFrame,
    bufferedThrough,
  } = recovery;
  const read = recordingSource({
    state,
    video,
    status,
    prompt,
    speed,
    capture,
    fetcher,
    recovery,
    renderIntent,
    setPlaybackRate,
    playVideo,
    applySeek,
    rejectUncoveredSeek,
    update,
    onFailure,
    resumeRead: at => onReadStalled(at, { timedOut: false }),
  });

  // Where viewing stopped: the last picture on the screen, not the clock beyond it.
  function stoppedAt() {
    return state.clip && (state.lastPresented ?? state.clip.start + currentOffset());
  }

  function currentOffset() {
    if (state.pendingSeek !== undefined) return state.pendingSeek;
    if (state.decoderRecovery) return state.decoderRecovery.from * state.mediaSpeed + state.startOffset;
    if (state.absoluteMediaClock && state.clip && state.lastPresented !== undefined)
      return state.lastPresented - state.clip.start;
    return video.currentTime * state.mediaSpeed + state.startOffset;
  }

  function syncSound() {
    sound.disabled = Number(speed.value) > 1;
    video.muted = sound.disabled || !state.soundOn || state.autoplayMuted;
    volume.hidden = video.muted;
    sound.setAttribute('aria-pressed', String(!video.muted));
    sound.title = sound.disabled
      ? 'צפייה מהירה ללא שמע'
      : state.autoplayMuted
        ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה'
        : '';
    sound.setAttribute('aria-label', sound.title || (video.muted ? 'הפעל שמע' : 'השתק'));
    sound.querySelector('use')?.setAttribute('href', iconAsset + '#' + (video.muted ? 'mute' : 'volume'));
  }

  function setPlaybackRate() {
    state.buildingReserve = false;
    try {
      video.playbackRate = Number(speed.value) / state.mediaSpeed;
      video.defaultPlaybackRate = video.playbackRate;
    } catch {
      status.textContent = 'הדפדפן אינו תומך במהירות שנבחרה.';
    }
  }

  // Only for ordinary single-camera viewing: a shared clock, a scan of full media
  // or a stream that has already arrived keeps its exact rate.
  function keepReserve() {
    const last = video.buffered.length - 1;
    if (state.mediaSpeed > 1) {
      const steady =
        state.streamFinished || state.held || state.sharedRate || !state.readyToPlay || last < 0 || video.paused;
      const rate =
        (Number(speed.value) / state.mediaSpeed) *
        (steady ? 1 : scanPace(video.buffered.end(last) - video.currentTime));
      if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
      return;
    }
    const applies =
      state.continuous &&
      !state.streamFinished &&
      !state.held &&
      !state.sharedRate &&
      state.mediaSpeed === 1 &&
      Number(speed.value) === 1 &&
      state.readyToPlay &&
      !state.decoderRecovery &&
      last >= 0 &&
      video.currentTime >= video.buffered.start(last);
    const ahead = applies ? video.buffered.end(last) - video.currentTime : Infinity;
    const building = ahead < (state.buildingReserve ? reserveFull : reserveLow);
    if (building === state.buildingReserve) return;
    state.buildingReserve = building;
    video.playbackRate = building ? reserveRate : Number(speed.value) / state.mediaSpeed;
  }

  function changeSpeed() {
    capture.retire();
    capture.render();
    interruptDecoderRecovery();
    const rate = Number(speed.value);
    if (state.continuous) state.continuousRate = rate;
    else state.clipRate = rate;
    syncSound();
    const readSpeed = Math.max(1, rate);
    const needsNewMedia = needsArchiveRead({
      readSpeed,
      requestedSpeed: state.requestedSpeed,
      mediaSpeed: state.mediaSpeed,
      clientRate: state.clientRate,
      streamFinished: state.streamFinished,
    });
    state.scanRefilling = false;
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
    if (state.clip && state.request && !state.request.signal.aborted && needsNewMedia) {
      const instant = state.clip.start + currentOffset();
      prepareSeek(true);
      onSeek(instant, { sameMoment: true });
      return;
    }
    setPlaybackRate();
    playVideo();
  }

  function renderIntent() {
    const action = state.decoderRecovery?.phase
      ? undefined
      : (state.decoderRecovery?.action ?? (state.sourceGap !== undefined ? 'המשך אחרי הפער' : undefined));
    recoveryButton.hidden = action === undefined;
    recoveryButton.textContent = action ?? '';
    const playing = state.sharedPlaying ?? state.wantsPlay;
    const label = (playing ? 'השהה' : 'נגן') + (state.sharedPlaying === undefined ? '' : ' הכול');
    if (playPause.getAttribute('aria-label') === label) return;
    playPause.setAttribute('aria-label', label);
    playPause.querySelector('use')?.setAttribute('href', iconAsset + '#' + (playing ? 'pause' : 'play'));
  }

  function update() {
    if (!state.clip) return;
    if (state.readyToPlay && state.pendingSeek === undefined)
      onPosition(state.clip.start + Math.min(currentOffset(), state.clip.duration));
  }

  // While a new read opens at the same moment, the last picture stays on the screen.
  function holdFrame() {
    if (video.hidden || !video.videoWidth || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const frame = document.createElement('canvas');
    frame.width = Math.min(heldFrameWidth, video.videoWidth);
    frame.height = Math.round((frame.width * video.videoHeight) / video.videoWidth);
    frame.className = 'archive-held-frame';
    frame.setAttribute('data-video-zoom-picture', '');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.transform = video.style.transform;
    try {
      frame.getContext('2d')?.drawImage(video, 0, 0, frame.width, frame.height);
    } catch {
      return;
    }
    state.heldFrame?.remove();
    state.heldFrame = frame;
    video.after(frame);
  }

  function releaseHeldFrame() {
    const frame = state.heldFrame;
    if (!frame) return;
    state.heldFrame = undefined;
    const remove = () => frame.remove();
    if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(remove);
    setTimeout(remove, typeof video.requestVideoFrameCallback === 'function' ? 400 : 0);
  }

  function showFrame() {
    if (!state.readyToPlay || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (video.hidden) {
      video.hidden = false;
      placeholder.hidden = true;
      releaseHeldFrame();
      const current = state.request;
      onFrame();
      if (state.request !== current || lifetime.signal.aborted) return;
    }
    if (!state.reportedReady) {
      clearTimeout(state.firstFrameTimer);
      state.reportedReady = true;
      onReady();
    }
  }

  /** @param {AbortController | undefined} controller @param {number} at @param {string} reason */
  function recoverRead(controller, at, reason) {
    if (!controller || controller !== state.request || controller.signal.aborted) return;
    playbackDiagnostic(reason);
    state.retryAt = at;
    controller.abort();
    state.readyToPlay = false;
    pauseVideo();
    if (onReadStalled(at, { timedOut: true })) return;
    state.wantsPlay = false;
    renderIntent();
    status.textContent = 'ההקלטה לא התקדמה. לחצו על נגן כדי לנסות שוב מאותה נקודה.';
    prompt.textContent = status.textContent;
    onFailure(status.textContent);
  }

  /** @param {AbortController} controller @param {number} at */
  function waitForFirstFrame(controller, at, extending = false) {
    clearTimeout(state.firstFrameTimer);
    if (!extending) {
      state.firstFrameTarget = at;
      state.firstFrameProgress = 0;
      state.firstFrameHardDeadline =
        performance.now() + firstFrameDeadlineMs + Math.min(90000, Math.max(0, at - (state.clip?.start ?? at)) * 1000);
    }
    state.firstFrameTimer = setTimeout(
      () => {
        if (controller !== state.request || controller.signal.aborted || state.reportedReady) return;
        if (document.hidden) waitForFirstFrame(controller, at);
        else recoverRead(controller, at, 'first-frame-timeout');
      },
      Math.min(firstFrameDeadlineMs, Math.max(0, state.firstFrameHardDeadline - performance.now())),
    );
  }

  /** @param {string} reason */
  function playbackDiagnostic(reason, detail = {}) {
    if (window.homehubArchiveDiagnostics !== true) return;
    video.dispatchEvent(
      new CustomEvent('homehub-archive-measurement', {
        detail: {
          stage: 'playback-state',
          reason,
          wantsPlay: state.wantsPlay,
          readyToPlay: state.readyToPlay,
          streamFinished: state.streamFinished,
          ...detail,
        },
      }),
    );
  }
  function pauseVideo() {
    state.playAttempt++;
    video.pause();
  }

  function playVideo() {
    if (
      state.held ||
      !state.clip ||
      !state.wantsPlay ||
      !state.readyToPlay ||
      !video.paused ||
      state.sourceGap !== undefined ||
      (state.decoderRecovery && state.decoderRecovery.phase !== 'playing')
    )
      return;
    if (Number(speed.value) > 1 && !state.streamFinished) {
      // A real gap is not a shortage of bytes. Preserve the explicit gap
      // action even during accelerated playback instead of waiting forever.
      showBufferedGap();
      if (state.sourceGap !== undefined) return;
      const decision = scanBufferDecision(
        video.buffered,
        video.currentTime,
        (state.clip.duration - state.startOffset) / state.mediaSpeed,
        video.playbackRate,
        state.scanRefilling,
        state.absoluteMediaClock,
      );
      if (!decision.ready) {
        if (
          !status.textContent ||
          status.textContent === waitingMessage ||
          status.textContent === scanMessage ||
          status.textContent === slowScanMessage
        ) {
          status.textContent = state.scanRefilling ? slowScanMessage : scanMessage;
        }
        return;
      }
    }
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
    const current = state.request;
    const revision = ++state.playAttempt;
    const attempt = state.decoderRecovery?.phase === 'playing' ? state.decoderRecovery : undefined;
    void video.play().catch(error => {
      if (state.request !== current || revision !== state.playAttempt) return;
      playbackDiagnostic('play-rejected', { denied: error.name === 'NotAllowedError' });
      if (error.name === 'NotAllowedError' && state.wantsPlay && state.readyToPlay && !state.held) {
        if (!video.muted) {
          state.autoplayMuted = true;
          syncSound();
          playVideo();
          return;
        }
        state.wantsPlay = false;
        if (attempt === state.decoderRecovery) interruptDecoderRecovery();
        renderIntent();
      }
    });
  }

  function applySeek() {
    if (state.pendingSeek === undefined || !state.clip || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const wanted = Math.max(0, (state.pendingSeek - state.startOffset) / state.mediaSpeed);
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      const lead =
        state.streamFinished || state.pendingSeek > state.clip.duration - 0.5 ? 0.025 : 0.3 / state.mediaSpeed;
      if (wanted < start - 0.3 || wanted > end - lead) continue;
      state.pendingSeek = undefined;
      state.readyToPlay = true;
      const target = Math.max(start, wanted);
      if (Math.abs(video.currentTime - target) > 0.015) video.currentTime = target;
      status.textContent = '';
      showFrame();
      playVideo();
      return;
    }
    // The camera starts at the keyframe before the chosen second and then sends
    // at the natural rate. Waiting for the exact second would show nothing for
    // up to a whole keyframe group, so a time picked on the ruler starts there.
    if (state.startNearby && !state.held && !state.streamFinished && video.buffered.length === 1) {
      const start = video.buffered.start(0);
      const early = (wanted - start) * state.mediaSpeed;
      const lead = state.mediaSpeed === 16 ? sparseLeadSeconds : keyframeLeadSeconds;
      if (early > 0 && early <= lead && video.buffered.end(0) - start >= 0.3 / state.mediaSpeed) {
        state.startNearby = false;
        state.pendingSeek = state.startOffset + start * state.mediaSpeed;
        applySeek();
        return;
      }
    }
    // When native seeking falls back to an earlier timestamp, the camera
    // may deliver the verified prefix at its natural recording rate. Keep
    // waiting only while that prefix demonstrably grows towards the target.
    const bufferedEnd = video.buffered.length ? video.buffered.end(video.buffered.length - 1) * state.mediaSpeed : 0;
    if (
      state.request &&
      !state.streamFinished &&
      bufferedEnd > state.firstFrameProgress + 0.5 &&
      bufferedEnd < state.pendingSeek - state.startOffset &&
      performance.now() < state.firstFrameHardDeadline
    ) {
      state.firstFrameProgress = bufferedEnd;
      waitForFirstFrame(state.request, state.firstFrameTarget, true);
      const remaining = Math.ceil(state.pendingSeek - state.startOffset - bufferedEnd);
      if (remaining > 2) {
        status.textContent = `טוען עד נקודת הזמן שנבחרה · נותרו ${remaining} שניות הקלטה`;
        prompt.textContent = status.textContent;
      }
    }
  }

  function rejectUncoveredSeek() {
    // MSE can finish an append before the video element has processed metadata.
    if (
      !state.streamFinished ||
      !state.clip ||
      state.pendingSeek === undefined ||
      video.readyState < HTMLMediaElement.HAVE_METADATA ||
      state.request?.signal.aborted ||
      state.rejectedSeek
    )
      return;
    state.rejectedSeek = true;
    clearTimeout(state.firstFrameTimer);
    state.retryAt = state.clip.start + state.pendingSeek;
    state.wantsPlay = false;
    renderIntent();
    status.textContent = 'נקודת הזמן שבחרת נמצאת מעבר לחלק שהתקבל.';
    onFailure(status.textContent);
  }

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
    if (sameMoment) holdFrame();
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
    waitForFirstFrame(controller, next.start + offset);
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
    update();
    await read({ next, url, offset, reopen, captureCamera, framesReported, controller });
  }

  /** @param {number} instant */
  function seekBuffered(instant) {
    if (
      !state.clip ||
      !state.request ||
      state.request.signal.aborted ||
      instant < state.clip.start ||
      instant >= state.clip.start + state.clip.duration
    )
      return false;
    const offset = Math.min(instant - state.clip.start, state.clip.duration - 0.12);
    const target = (offset - state.startOffset) / state.mediaSpeed;
    const buffered = video.buffered;
    const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
    const covered = Array.from({ length: buffered.length }, (_, i) => i).some(
      i => target >= buffered.start(i) - 0.015 && target <= buffered.end(i) - 0.025,
    );
    if (!covered && (state.streamFinished || !buffered.length || target < end || target > end + 2 / state.mediaSpeed))
      return false;
    capture.retire();
    clearTimeout(state.waitingTimer);
    clearTimeout(state.decoderRecovery?.timer);
    state.sourceGap = state.decoderRecovery = undefined;
    state.lastAutomaticRecovery = undefined;
    renderIntent();
    state.pendingSeek = offset;
    state.startNearby = false;
    state.rejectedSeek = state.scanRefilling = false;
    state.readyToPlay = false;
    state.reportedReady = false;
    waitForFirstFrame(state.request, state.clip.start + offset);
    invalidatePresentedFrame();
    if (!covered) pauseVideo();
    status.textContent = 'טוען את נקודת הזמן…';
    applySeek();
    update();
    return true;
  }

  listen(recoveryButton, 'click', () => {
    if (!state.clip) return;
    if (state.decoderRecovery) {
      // An eviction or append may change the available action between
      // rendering the button and the click. Never reinterpret a click as a skip.
      if (refreshDecoderRecovery()) return;
      const target = state.decoderRecovery.replay ? state.decoderRecovery.from : state.decoderRecovery.to;
      state.decoderRecovery = undefined;
      state.wantsPlay = true;
      if (!seekBuffered(state.clip.start + state.startOffset + target * state.mediaSpeed)) {
        state.wantsPlay = false;
        renderIntent();
        status.textContent = 'טווח ההמשך כבר אינו זמין במאגר. בחרו נקודת זמן או המשיכו מהמיקום הנוכחי.';
      }
      return;
    }
    if (state.sourceGap !== undefined) {
      const instant = state.clip.start + state.startOffset + state.sourceGap.to * state.mediaSpeed;
      state.wantsPlay = true;
      if (!seekBuffered(instant)) {
        state.sourceGap = undefined;
        renderIntent();
        onSeek(instant);
      }
      return;
    }
  });

  listen(playPause, 'click', () => {
    if (state.sharedPlaying !== undefined) {
      onTogglePlayback?.();
      return;
    }
    if (!state.clip && state.retryAt !== undefined) {
      state.wantsPlay = true;
      renderIntent();
      onSeek(state.retryAt, { sameMoment: true });
      return;
    }
    if ((video.ended || (!state.readyToPlay && state.request?.signal.aborted)) && state.clip) {
      state.wantsPlay = true;
      renderIntent();
      onSeek(
        state.retryAt ?? (video.ended && !state.continuous ? state.clip.start : state.clip.start + currentOffset()),
      );
      return;
    }
    state.wantsPlay = !state.wantsPlay;
    renderIntent();
    if (!state.wantsPlay) {
      interruptDecoderRecovery();
      playbackDiagnostic('user-pause');
      state.scanRefilling = false;
      pauseVideo();
    } else if (state.readyToPlay) playVideo();
  });
  listen(sound, 'click', () => {
    state.soundOn = video.muted;
    state.autoplayMuted = false;
    syncSound();
    if (state.soundOn && state.wantsPlay && state.readyToPlay) playVideo();
  });
  listen(video, 'seeking', () => {
    if (state.captureSource?.mediaMs !== undefined) capture.retire();
    if (state.sourceGap) state.sourceGap.interrupted = true;
    invalidatePresentedFrame();
  });
  listen(video, 'seeked', () => {
    if (state.decoderRecovery?.phase !== 'seeking' || state.request?.signal.aborted) return;
    const { from, to } = state.decoderRecovery;
    if (
      !state.wantsPlay ||
      document.hidden ||
      !bufferedThrough(from, to) ||
      Math.abs(video.currentTime - from) > 0.08
    ) {
      interruptDecoderRecovery();
      return;
    }
    state.decoderRecovery.phase = 'playing';
    playVideo();
  });
  for (const event of /** @type {const} */ (['timeupdate', 'play', 'pause', 'ended'])) listen(video, event, update);
  listen(video, 'timeupdate', keepReserve);
  listen(video, 'waiting', () => {
    if (Number(speed.value) > 1 && state.wantsPlay && state.readyToPlay && !state.streamFinished && !video.seeking) {
      // A queued waiting event may arrive after an append has already restored
      // future data. Do not pause a healthy decoder because of that old event.
      if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      showBufferedGap();
      if (state.sourceGap !== undefined) return;
      playbackDiagnostic('scan-buffering');
      state.scanRefilling = true;
      pauseVideo();
      setPlaybackRate();
      status.textContent = slowScanMessage;
      return;
    }
    clearTimeout(state.waitingTimer);
    const waitingRequest = state.request;
    state.waitingTimer = setTimeout(() => {
      if (waitingRequest !== state.request || waitingRequest?.signal.aborted) return;
      showBufferedGap();
      if (
        state.wantsPlay &&
        state.readyToPlay &&
        !status.textContent &&
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
      ) {
        status.textContent = waitingMessage;
      }
    }, 450);
  });
  listen(video, 'canplay', resumeFilledGap);
  listen(video, 'playing', () => {
    state.scanRefilling = false;
  });
  for (const event of /** @type {const} */ (['playing', 'pause']))
    listen(video, event, () => {
      clearTimeout(state.waitingTimer);
      if (status.textContent === waitingMessage) status.textContent = '';
    });
  listen(video, 'ended', () => {
    if (!video.ended || !state.clip) return;
    capture.retire();
    const at = stoppedAt();
    if (state.interrupted) {
      state.interrupted = false;
      state.retryAt ??= at;
      if (state.retryAt !== undefined && onReadStalled(state.retryAt, { timedOut: false })) return;
      state.wantsPlay = false;
      renderIntent();
      status.textContent = 'הקריאה מהכרטיס נקטעה. לחצו על נגן כדי להמשיך מאותה נקודה.';
      onFailure(status.textContent);
      return;
    }
    let result = state.completed;
    state.completed = undefined;
    if (
      result?.verifiedEnd !== undefined &&
      state.mediaSpeed === 1 &&
      (!state.readyToPlay ||
        video.seeking ||
        state.decoderRecovery ||
        state.lastPresented === undefined ||
        state.lastPresented < result.verifiedEnd - boundaryFrameLookback ||
        state.lastPresented > result.verifiedEnd + boundaryTolerance)
    ) {
      result = { unverified: true, nextCandidate: result.verifiedEnd };
    }
    if (result?.unverified) state.retryAt ??= at;
    if (window.homehubArchiveDiagnostics === true) {
      const reason = result?.unverified
        ? 'unverified'
        : result?.gapStart !== undefined
          ? 'source-gap'
          : result?.verifiedEnd !== undefined
            ? 'verified-boundary'
            : 'unknown';
      video.dispatchEvent(
        new CustomEvent('homehub-archive-measurement', {
          detail: { stage: 'presentation-end', reason },
        }),
      );
    }
    if (!result || !onEnded(result)) {
      state.wantsPlay = false;
      renderIntent();
      onStopped();
    }
  });
  listen(video, 'error', () => {
    if (!state.request || state.request.signal.aborted || !video.error) return;
    capture.retire();
    const at = stoppedAt();
    state.request.abort();
    if (at !== undefined && onReadStalled(at, { timedOut: false })) return;
    state.retryAt = at;
    state.wantsPlay = false;
    renderIntent();
    status.textContent = cameraErrors.clipIncomplete ?? '';
    onFailure(status.textContent);
  });
  for (const event of /** @type {const} */ (['loadedmetadata', 'loadeddata', 'progress', 'canplay', 'seeked']))
    listen(video, event, () => {
      applySeek();
      rejectUncoveredSeek();
      showFrame();
      playVideo();
      update();
    });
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
    seekBuffered,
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
    /** @param {number} at */
    catchUp(at) {
      if (
        state.held ||
        !state.wantsPlay ||
        !state.readyToPlay ||
        !state.clip ||
        video.seeking ||
        video.ended ||
        state.sourceGap ||
        state.decoderRecovery ||
        at - (state.clip.start + currentOffset()) < 1.5
      )
        return;
      const target = (at - state.clip.start - state.startOffset) / state.mediaSpeed;
      for (let i = 0; i < video.buffered.length; i++) {
        if (target < video.buffered.start(i) || target + 0.35 > video.buffered.end(i)) continue;
        // Only correct within verified, already buffered media. Never jump a source gap.
        if (video.currentTime < video.buffered.start(i) - 0.015) return;
        invalidatePresentedFrame();
        video.currentTime = target;
        return;
      }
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

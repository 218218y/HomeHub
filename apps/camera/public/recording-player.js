import { cameraErrors, checked } from './camera-http.js';
import { waitForMedia } from './archive-media-lifecycle.js';
import { nextWindow, verifiedWindow, identicalInit, boundaryTolerance } from './archive-window.js';
import { archiveBoundary } from './archive-coverage.js';
import { needsArchiveRead, scanBufferDecision, archivePrefetchLead, archiveSeekOffset } from './archive-scan-buffer.js';
import { mediaChunks } from './archive-stream.js';
import { attachZoom } from './video-zoom.js';
import { savedCameraAudio } from './layout-preference.js';
import { bindMediaRecording } from './live-recording.js';

/**
 * @typedef {{start: number, duration: number, event?: boolean}} Clip
 * @typedef {Clip & {progressive?: boolean | undefined}} Batch
 * @typedef {{from: number, to: number, cursor: number, interrupted: boolean}} SourceGap
 * @typedef {{
 *   from: number, to: number, contiguous?: boolean, phase?: 'seeking' | 'playing' | undefined,
 *   replay?: boolean | undefined, action?: string | undefined, interrupted?: boolean, started?: number,
 *   timer?: ReturnType<typeof setTimeout>
 * }} DecoderRecovery The decoder stopped at `from`, and `to` is the next place it can play.
 */

const archiveRecordingTab = crypto.randomUUID();

const boundaryFrameLookback = 0.25; // A final frame precedes the exclusive source end.
// Cameras send recordings at their natural rate and go silent for up to a second
// and a half between files. Playing slightly slower until this much is buffered
// lets the picture continue through that silence.
const reserveRate = 0.94;
const reserveLow = 1.2;
const reserveFull = 2;
const keyframeLeadSeconds = 4.5; // The longest measured keyframe group, with its seek margin.
const bufferedGapLookahead = 0.25; // The decoder can stall before the end of the current range.
const archiveBackBuffer = 45; // Source seconds retained for short backward seeks.
const provisionalLimit = 16 * 1024 * 1024; // Match the Camera Device whole-file budget.

/** @param {HTMLElement} controls @param {() => void} change @param {AbortSignal} signal */
function playbackSpeed(controls, change, signal) {
  const trigger = /** @type {HTMLButtonElement} */ (controls.querySelector('.recording-speed'));
  const menu = /** @type {HTMLElement} */ (controls.querySelector('.recording-speed-menu'));
  const options = [...menu.querySelectorAll('button')];
  menu.id = 'recording-speed-' + crypto.randomUUID();
  trigger.setAttribute('popovertarget', menu.id);
  trigger.setAttribute('aria-controls', menu.id);
  let value = 1;

  /** @param {number | string} rate */
  function update(rate) {
    value = Number(rate);
    trigger.textContent = value + '×';
    trigger.setAttribute('aria-label', 'מהירות צפייה ' + trigger.textContent);
    for (const option of options) option.setAttribute('aria-pressed', String(Number(option.value) === value));
  }

  function position() {
    if (!menu.matches(':popover-open')) return;
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    const left = anchor.right + width + 8 <= innerWidth - 8 ? anchor.right + 8 : anchor.left - width - 8;
    const top = anchor.top + (anchor.height - height) / 2;
    menu.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
  }

  function close() {
    if (menu.matches(':popover-open')) menu.hidePopover();
  }

  menu.addEventListener(
    'beforetoggle',
    event => {
      menu.style.visibility = event.newState === 'open' ? 'hidden' : '';
    },
    { signal },
  );
  menu.addEventListener(
    'toggle',
    event => {
      if (event.newState !== 'open') return;
      position();
      menu.style.visibility = '';
      /** @type {HTMLElement | null} */
      const pressed = menu.querySelector('[aria-pressed="true"]:enabled');
      pressed?.focus({ preventScroll: true });
    },
    { signal },
  );
  window.addEventListener('resize', position, { signal });
  window.addEventListener('scroll', position, { capture: true, passive: true, signal });
  const layout = new ResizeObserver(position);
  layout.observe(controls);
  signal.addEventListener('abort', () => layout.disconnect(), { once: true });
  for (const option of options)
    option.addEventListener(
      'click',
      () => {
        close();
        trigger.focus({ preventScroll: true });
        if (Number(option.value) === value) return;
        update(option.value);
        change();
      },
      { signal },
    );
  update(value);
  return {
    /** @returns {number} */
    get value() {
      return value;
    },
    /** @param {number | string} rate */
    set value(rate) {
      update(rate);
    },
    /** @param {boolean} allowed */
    allowFast(allowed) {
      for (const option of options) option.disabled = !allowed && Number(option.value) > 1;
    },
    close,
  };
}

/**
 * @param {{
 *   screen: HTMLElement, controls: HTMLElement, status: HTMLElement, onSeek: (at: number) => void,
 *   onPosition?: (at: number) => void, onStopped?: () => void, onFrame?: () => void,
 *   onEnded?: (boundary: import('./archive-coverage.js').Boundary) => boolean,
 *   onReady?: (() => void) | undefined, onFailure?: (message: string | null) => void,
 *   onReadStalled?: (at: number) => boolean, onTogglePlayback?: (() => void) | undefined,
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
  /** @type {AbortController | undefined} */
  let request;
  /** @type {Clip | undefined} */
  let clip;
  /** @type {string | undefined} */
  let objectUrl;
  /** @type {number | undefined} */
  let pendingSeek;
  /** @type {import('./archive-coverage.js').Boundary | undefined} */
  let completed;
  /** @type {number | undefined} */
  let retryAt;
  /** @type {number | undefined} */
  let lastPresented;
  /** @type {(() => void) | undefined} */
  let restartFrameWatch;
  let rejectedSeek = false;
  let startOffset = 0;
  let mediaSpeed = 1,
    requestedSpeed = 1,
    continuousRate = 1,
    clipRate = 1,
    continuous = true;
  let streamFinished = false,
    clientRate = false,
    scanRefilling = false;
  let soundOn = savedCameraAudio();
  let autoplayMuted = false;
  let wantsPlay = true;
  let readyToPlay = false;
  let startNearby = false,
    buildingReserve = false;
  let reportedReady = false,
    held = false,
    sharedRate = false,
    absoluteMediaClock = false;
  /** @type {boolean | undefined} */
  let sharedPlaying;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let waitingTimer;
  /** @type {SourceGap | undefined} */
  let sourceGap;
  /** @type {DecoderRecovery | undefined} */
  let decoderRecovery;
  /** @type {number | undefined} */
  let lastAutomaticRecovery;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let firstFrameTimer;
  let firstFrameTarget = 0,
    firstFrameProgress = 0,
    firstFrameHardDeadline = 0;
  /** @type {import('./live-recording.js').Source | undefined} */
  let captureSource;
  /** @type {number | undefined} */
  let captureEnd;
  /** @type {string | undefined} */
  let captureHint;
  /** @type {HTMLButtonElement | null} */
  const captureButton = controls.querySelector('.recording-capture');
  /** @type {HTMLElement | null} */
  const capturePanel = screen.querySelector('.archive-capture-status');
  const recording =
    captureButton &&
    capturePanel &&
    bindMediaRecording(captureButton, capturePanel, archiveRecordingTab, {
      source: () => (captureSource?.mediaMs === undefined ? undefined : captureSource),
      includeAudio: () =>
        /** @type {HTMLInputElement | null} */ (document.getElementById('record-source-audio'))?.checked ?? true,
      unavailable: () => captureHint && (Number(speed.value) === 1 ? captureHint : 'הקלטה זמינה במהירות 1×'),
      label: 'הקלט צפייה מהארכיון',
      signal: lifetime.signal,
    });
  const gapMessage = 'הניגון נעצר בין טווחים שנטענו. אפשר להמשיך מהתמונה הזמינה הבאה.';
  const waitingMessage = 'ממתין להמשך ההקלטה…';
  const scanMessage = 'מכין רצף לצפייה מהירה…';
  const slowScanMessage = 'מאגר הצפייה המהירה התרוקן. הצפייה תימשך כשהמאגר יספיק.';
  const recoveringMessage = 'מחדש ניגון מהתמונה האחרונה…';
  const initialPrompt = prompt.textContent;

  function retireCapture() {
    if (!captureSource || !recording) return;
    const { generation, camera, view } = captureSource;
    // stop() snapshots the last presented frame before the source can change.
    void recording.stop().finally(() =>
      fetch('/api/live-recordings/' + camera + '/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'live-recording' },
        body: JSON.stringify({ id: generation, generation, view, tab: archiveRecordingTab }),
        keepalive: true,
        signal: AbortSignal.timeout(4500),
      }).catch(() => {}),
    );
    captureSource = captureEnd = undefined;
    captureHint = 'בחרו מחדש את הקטע כדי להקליט ממנו';
    recording.render();
  }
  if (recording) window.addEventListener('pagehide', retireCapture, { signal: lifetime.signal });

  function currentOffset() {
    if (pendingSeek !== undefined) return pendingSeek;
    if (decoderRecovery) return decoderRecovery.from * mediaSpeed + startOffset;
    if (absoluteMediaClock && clip && lastPresented !== undefined) return lastPresented - clip.start;
    return video.currentTime * mediaSpeed + startOffset;
  }

  function syncSound() {
    sound.disabled = Number(speed.value) > 1;
    video.muted = sound.disabled || !soundOn || autoplayMuted;
    volume.hidden = video.muted;
    sound.setAttribute('aria-pressed', String(!video.muted));
    sound.title = sound.disabled ? 'צפייה מהירה ללא שמע' : autoplayMuted ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה' : '';
    sound.setAttribute('aria-label', sound.title || (video.muted ? 'הפעל שמע' : 'השתק'));
    sound.querySelector('use')?.setAttribute('href', iconAsset + '#' + (video.muted ? 'mute' : 'volume'));
  }

  function setPlaybackRate() {
    buildingReserve = false;
    try {
      video.playbackRate = Number(speed.value) / mediaSpeed;
      video.defaultPlaybackRate = video.playbackRate;
    } catch {
      status.textContent = 'הדפדפן אינו תומך במהירות שנבחרה.';
    }
  }

  // Only for ordinary single-camera viewing: a shared clock, a scan or a stream
  // that has already arrived keeps its exact rate.
  function keepReserve() {
    const last = video.buffered.length - 1;
    const applies =
      continuous &&
      !streamFinished &&
      !held &&
      !sharedRate &&
      mediaSpeed === 1 &&
      Number(speed.value) === 1 &&
      readyToPlay &&
      !decoderRecovery &&
      last >= 0 &&
      video.currentTime >= video.buffered.start(last);
    const ahead = applies ? video.buffered.end(last) - video.currentTime : Infinity;
    const building = ahead < (buildingReserve ? reserveFull : reserveLow);
    if (building === buildingReserve) return;
    buildingReserve = building;
    video.playbackRate = building ? reserveRate : Number(speed.value) / mediaSpeed;
  }

  function changeSpeed() {
    retireCapture();
    recording?.render();
    interruptDecoderRecovery();
    const rate = Number(speed.value);
    if (continuous) continuousRate = rate;
    else clipRate = rate;
    syncSound();
    const readSpeed = Math.max(1, rate);
    const needsNewMedia = needsArchiveRead({ readSpeed, requestedSpeed, mediaSpeed, clientRate, streamFinished });
    scanRefilling = false;
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
    if (clip && request && !request.signal.aborted && needsNewMedia) {
      const instant = clip.start + currentOffset();
      prepareSeek();
      onSeek(instant);
      return;
    }
    setPlaybackRate();
    playVideo();
  }

  function renderIntent() {
    const action = decoderRecovery?.phase
      ? undefined
      : (decoderRecovery?.action ?? (sourceGap !== undefined ? 'המשך אחרי הפער' : undefined));
    recoveryButton.hidden = action === undefined;
    recoveryButton.textContent = action ?? '';
    const playing = sharedPlaying ?? wantsPlay;
    const label = (playing ? 'השהה' : 'נגן') + (sharedPlaying === undefined ? '' : ' הכול');
    if (playPause.getAttribute('aria-label') === label) return;
    playPause.setAttribute('aria-label', label);
    playPause.querySelector('use')?.setAttribute('href', iconAsset + '#' + (playing ? 'pause' : 'play'));
  }

  function update() {
    if (!clip) return;
    if (readyToPlay && pendingSeek === undefined) onPosition(clip.start + Math.min(currentOffset(), clip.duration));
  }

  function showFrame() {
    if (!readyToPlay || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (video.hidden) {
      video.hidden = false;
      placeholder.hidden = true;
      const current = request;
      onFrame();
      if (request !== current || lifetime.signal.aborted) return;
    }
    if (!reportedReady) {
      clearTimeout(firstFrameTimer);
      reportedReady = true;
      onReady();
    }
  }

  /** @param {AbortController | undefined} controller @param {number} at @param {string} reason */
  function recoverRead(controller, at, reason) {
    if (!controller || controller !== request || controller.signal.aborted) return;
    playbackDiagnostic(reason);
    retryAt = at;
    controller.abort();
    readyToPlay = false;
    pauseVideo();
    if (onReadStalled(at)) return;
    wantsPlay = false;
    renderIntent();
    status.textContent = 'ההקלטה לא התקדמה. לחצו על נגן כדי לנסות שוב מאותה נקודה.';
    prompt.textContent = status.textContent;
    onFailure(status.textContent);
  }

  /** @param {AbortController} controller @param {number} at */
  function waitForFirstFrame(controller, at, extending = false) {
    clearTimeout(firstFrameTimer);
    if (!extending) {
      firstFrameTarget = at;
      firstFrameProgress = 0;
      firstFrameHardDeadline =
        performance.now() + firstFrameDeadlineMs + Math.min(90000, Math.max(0, at - (clip?.start ?? at)) * 1000);
    }
    firstFrameTimer = setTimeout(
      () => {
        if (controller !== request || controller.signal.aborted || reportedReady) return;
        if (document.hidden) waitForFirstFrame(controller, at);
        else recoverRead(controller, at, 'first-frame-timeout');
      },
      Math.min(firstFrameDeadlineMs, Math.max(0, firstFrameHardDeadline - performance.now())),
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
          wantsPlay,
          readyToPlay,
          streamFinished,
          ...detail,
        },
      }),
    );
  }

  let playAttempt = 0;
  function pauseVideo() {
    playAttempt++;
    video.pause();
  }

  function playVideo() {
    if (
      held ||
      !clip ||
      !wantsPlay ||
      !readyToPlay ||
      !video.paused ||
      sourceGap !== undefined ||
      (decoderRecovery && decoderRecovery.phase !== 'playing')
    )
      return;
    if (Number(speed.value) > 1 && !streamFinished) {
      // A real gap is not a shortage of bytes. Preserve the explicit gap
      // action even during accelerated playback instead of waiting forever.
      showBufferedGap();
      if (sourceGap !== undefined) return;
      const decision = scanBufferDecision(
        video.buffered,
        video.currentTime,
        (clip.duration - startOffset) / mediaSpeed,
        video.playbackRate,
        scanRefilling,
        absoluteMediaClock,
      );
      if (!decision.ready) {
        if (
          !status.textContent ||
          status.textContent === waitingMessage ||
          status.textContent === scanMessage ||
          status.textContent === slowScanMessage
        ) {
          status.textContent = scanRefilling ? slowScanMessage : scanMessage;
        }
        return;
      }
    }
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
    const current = request;
    const revision = ++playAttempt;
    const attempt = decoderRecovery?.phase === 'playing' ? decoderRecovery : undefined;
    void video.play().catch(error => {
      if (request !== current || revision !== playAttempt) return;
      playbackDiagnostic('play-rejected', { denied: error.name === 'NotAllowedError' });
      if (error.name === 'NotAllowedError' && wantsPlay && readyToPlay && !held) {
        if (!video.muted) {
          autoplayMuted = true;
          syncSound();
          playVideo();
          return;
        }
        wantsPlay = false;
        if (attempt === decoderRecovery) interruptDecoderRecovery();
        renderIntent();
      }
    });
  }

  function applySeek() {
    if (pendingSeek === undefined || !clip || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const wanted = Math.max(0, (pendingSeek - startOffset) / mediaSpeed);
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      const lead = streamFinished || pendingSeek > clip.duration - 0.5 ? 0.025 : 0.3 / mediaSpeed;
      if (wanted < start - 0.3 || wanted > end - lead) continue;
      pendingSeek = undefined;
      readyToPlay = true;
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
    if (startNearby && !held && !streamFinished && video.buffered.length === 1) {
      const start = video.buffered.start(0);
      const early = (wanted - start) * mediaSpeed;
      if (early > 0 && early <= keyframeLeadSeconds && video.buffered.end(0) - start >= 0.3 / mediaSpeed) {
        startNearby = false;
        pendingSeek = startOffset + start * mediaSpeed;
        applySeek();
        return;
      }
    }
    // When native seeking falls back to an earlier timestamp, the camera
    // may deliver the verified prefix at its natural recording rate. Keep
    // waiting only while that prefix demonstrably grows towards the target.
    const bufferedEnd = video.buffered.length ? video.buffered.end(video.buffered.length - 1) * mediaSpeed : 0;
    if (
      request &&
      !streamFinished &&
      bufferedEnd > firstFrameProgress + 0.5 &&
      bufferedEnd < pendingSeek - startOffset &&
      performance.now() < firstFrameHardDeadline
    ) {
      firstFrameProgress = bufferedEnd;
      waitForFirstFrame(request, firstFrameTarget, true);
      const remaining = Math.ceil(pendingSeek - startOffset - bufferedEnd);
      if (remaining > 2) {
        status.textContent = `טוען עד נקודת הזמן שנבחרה · נותרו ${remaining} שניות הקלטה`;
        prompt.textContent = status.textContent;
      }
    }
  }

  function rejectUncoveredSeek() {
    // MSE can finish an append before the video element has processed metadata.
    if (
      !streamFinished ||
      !clip ||
      pendingSeek === undefined ||
      video.readyState < HTMLMediaElement.HAVE_METADATA ||
      request?.signal.aborted ||
      rejectedSeek
    )
      return;
    rejectedSeek = true;
    clearTimeout(firstFrameTimer);
    retryAt = clip.start + pendingSeek;
    wantsPlay = false;
    renderIntent();
    status.textContent = 'נקודת הזמן שבחרת נמצאת מעבר לחלק שהתקבל.';
    onFailure(status.textContent);
  }

  function reset(keepZoom = false) {
    speed.close();
    retireCapture();
    captureHint = undefined;
    recording?.render();
    clearTimeout(waitingTimer);
    clearTimeout(firstFrameTimer);
    clearTimeout(decoderRecovery?.timer);
    request?.abort();
    request = clip = pendingSeek = completed = undefined;
    streamFinished = rejectedSeek = absoluteMediaClock = clientRate = scanRefilling = false;
    retryAt = sourceGap = decoderRecovery = lastPresented = lastAutomaticRecovery = undefined;
    mediaSpeed = requestedSpeed = 1;
    readyToPlay = false;
    reportedReady = false;
    wantsPlay = true;
    pauseVideo();
    video.hidden = true;
    if (video.hasAttribute('src') || video.srcObject) {
      video.srcObject = null;
      video.removeAttribute('src');
      video.load();
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    if (!keepZoom) zoom.reset();
    placeholder.hidden = false;
    prompt.textContent = initialPrompt;
    controls.hidden = true;
    renderIntent();
    status.textContent = '';
  }

  function prepareSeek() {
    const intent = video.ended || wantsPlay;
    reset(true);
    wantsPlay = intent;
    prompt.textContent = 'טוען את נקודת הזמן שנבחרה…';
  }

  function invalidatePresentedFrame() {
    lastPresented = undefined;
    restartFrameWatch?.();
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
    const intent = video.ended || wantsPlay;
    reset(true);
    const controller = (request = new AbortController());
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) {
          retireCapture();
          if (sourceGap) sourceGap.interrupted = true;
          if (decoderRecovery) {
            wantsPlay = false;
            interruptDecoderRecovery();
            renderIntent();
          }
        } else resumeFilledGap();
      },
      { signal: controller.signal },
    );
    clip = next;
    offset = archiveSeekOffset(offset, next.duration);
    pendingSeek = offset;
    startNearby = nearestFrame;
    startOffset = 0;
    wantsPlay = intent;
    waitForFirstFrame(controller, next.start + offset);
    controller.signal.addEventListener(
      'abort',
      () => {
        if (request === controller) clearTimeout(firstFrameTimer);
      },
      { once: true },
    );
    renderIntent();
    const url = new URL(path, location.href);
    continuous = url.searchParams.get('continuous') === '1';
    speed.allowFast(continuous);
    speed.value = String(sharedRate ? 1 : continuous ? continuousRate : clipRate);
    const framesReported = typeof video.requestVideoFrameCallback === 'function';
    if (captureCamera) captureHint = framesReported ? 'ממתין לתמונה מההקלטה' : 'הדפדפן אינו מספק אישור הצגת תמונה';
    recording?.render();
    syncSound();
    requestedSpeed = Math.max(1, Number(speed.value));
    if (requestedSpeed > 1) url.searchParams.set('speed', String(requestedSpeed));
    url.searchParams.set('stream', '1');
    url.searchParams.set('receipt', '1');
    if (offset > 0) url.searchParams.set('offset', String(Math.round(offset * 1000)));
    status.textContent = 'טוען הקלטה מהכרטיס…';
    prompt.textContent = 'טוען את נקודת הזמן שנבחרה…';
    controls.hidden = false;
    update();
    /** @type {MediaSource | undefined} */
    let source;
    /** @type {SourceBuffer | undefined} */
    let buffer;
    /** @type {Uint8Array<ArrayBuffer> | undefined} */
    let init;
    let trimmedTo = 0;
    /** @type {Batch} */
    let batch = next;
    let windowUrl = url;
    /** @type {import('./archive-stream.js').Completion | undefined} */
    let completion;
    /** @type {ReadableStream<Uint8Array<ArrayBuffer>> | null | undefined} */
    let responseBody;
    let appendStarted = false;
    let previousFetchMs = 0;
    let consumedMediaBytes = 0;
    let reportConsumptionAt = 0;
    const generation = window.homehubArchiveDiagnostics === true ? crypto.randomUUID() : undefined;
    /** @type {string | undefined} */
    let traceId;
    /** @type {Record<string, unknown> | undefined} */
    let diagnosedReport;
    let measurementWindow = 0;
    /** @type {((stage: string, detail: object) => void) | undefined} */
    const diagnostic =
      window.homehubArchiveDiagnostics === true
        ? (stage, detail) =>
            video.dispatchEvent(
              new CustomEvent('homehub-archive-measurement', {
                detail: { stage, generation, traceId, measurementWindow, ...detail },
              }),
            )
        : undefined;

    /** @param {Record<string, unknown> | undefined} report @param {number} [windowEnd] @param {number} [batchOffset] */
    function diagnoseReceipt(report, windowEnd, batchOffset = 0) {
      if (!diagnostic || !report || diagnosedReport === report) return;
      diagnosedReport = report;
      if (Number.isSafeInteger(windowEnd))
        diagnostic('source-receipt', {
          receipt: report,
          start: batch.start,
          end: windowEnd,
          offset: Math.round(batchOffset * 1000),
          outcome: { terminal: completion?.terminal, next: completion?.next ?? null },
        });
      if (report.timing) diagnostic('timing', { timing: report.timing });
      if (report.inputEvidence) diagnostic('input', { evidence: report.inputEvidence });
      if (report.nativeStop) diagnostic('producer-stop', { stop: report.nativeStop });
    }

    /** @param {AbortSignal} signal @param {boolean} initial */
    async function fetchWindow(signal, initial) {
      const capturing = initial && captureCamera && recording && framesReported && Number(speed.value) === 1;
      /** @type {RequestInit} */
      const options = { signal, ...(capturing && { headers: { 'X-Camera-Capture-Tab': archiveRecordingTab } }) };
      try {
        return await checked(fetcher(windowUrl, options));
      } catch (error) {
        if (/** @type {{code?: string}} */ (error).code !== 'sessionExpired' || !reopen || signal.aborted) throw error;
        status.textContent = 'מחדש את החיבור להקלטות…';
        const owner = await reopen();
        signal.throwIfAborted();
        if (owner) {
          url.searchParams.set('view', owner);
          windowUrl.searchParams.set('view', owner);
        }
        return checked(fetcher(windowUrl, options));
      }
    }

    /** @param {SourceBuffer} target @param {AbortSignal} signal */
    async function trim(target, signal, onQuota = false) {
      const played =
        decoderRecovery?.from ??
        (absoluteMediaClock && clip && lastPresented !== undefined
          ? (lastPresented - clip.start - startOffset) / mediaSpeed
          : video.currentTime);
      const before = Math.max(0, played - (onQuota ? 5 : archiveBackBuffer / mediaSpeed));
      if (before <= trimmedTo + (onQuota ? 0.5 : 15) || !target.buffered.length || target.buffered.start(0) >= before)
        return false;
      await waitForMedia(target, 'updateend', signal, () => target.remove(0, before));
      signal.throwIfAborted();
      trimmedTo = before;
      return true;
    }

    /** @param {SourceBuffer} target @param {Uint8Array<ArrayBuffer>} chunk @param {AbortSignal} signal */
    async function append(target, chunk, signal) {
      try {
        await waitForMedia(target, 'updateend', signal, () => target.appendBuffer(chunk));
      } catch (error) {
        const full = /** @type {Error} */ (error).name === 'QuotaExceededError';
        if (!full || !(await trim(target, signal, true))) throw error;
        await waitForMedia(target, 'updateend', signal, () => target.appendBuffer(chunk));
      }
      signal.throwIfAborted();
      await trim(target, signal);
      signal.throwIfAborted();
    }

    try {
      /** @type {string | undefined} */
      let firstType;
      for (;;) {
        const initial = batch === next;
        measurementWindow++;
        appendStarted = false;
        traceId = undefined;
        const started = performance.now();
        /** @type {AbortSignal | undefined} */
        let probation;
        /** @type {number | undefined} */
        let firstMediaMs;
        const playbackSignal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout((Math.max(batch.duration + 25, continuous ? 330 : 85) + 6) * 1000),
        ]);
        let signal = playbackSignal;
        if (!initial && !batch.progressive) {
          const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
          const lead = ((end - video.currentTime) / video.playbackRate) * 1000;
          if (lead <= previousFetchMs) {
            diagnostic?.('join', { reason: 'insufficient-probation-lead' });
            break;
          }
          probation = AbortSignal.timeout(Math.ceil(lead));
          signal = AbortSignal.any([playbackSignal, probation]);
        }
        let response;
        try {
          response = await fetchWindow(signal, initial);
        } catch (error) {
          if (!controller.signal.aborted && probation?.aborted) {
            diagnostic?.('join', { reason: 'probation-deadline' });
            break;
          }
          throw error;
        }
        const body = response.body;
        responseBody = body;
        signal.throwIfAborted();
        if (!body) throw new Error(cameraErrors.clipIncomplete);
        completion = {};
        if (diagnostic) {
          try {
            const id = JSON.parse(response.headers.get('X-Camera-Archive-Decision') ?? 'null')?.id;
            if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) traceId = id;
          } catch {
            /* Leave the request uncorrelated if the header is unavailable. */
          }
        }
        const offsetMs = response.headers.get('X-Camera-Start-Offset') ?? '0';
        if (initial && !/^\d{1,6}$/.test(offsetMs)) throw new Error(cameraErrors.clipIncomplete);
        const batchOffset = Number(offsetMs) / 1000;
        const compression = Number(response.headers.get('X-Camera-Media-Speed'));
        const batchSpeed = compression === 4 || compression === 16 ? compression : 1;
        const batchClientRate = batchSpeed === 1 && response.headers.get('X-Camera-Rate-Mode') === 'client';
        const framed = Boolean(response.headers.get('X-Camera-Video-Type'));
        const receiptLimit =
          diagnostic && response.headers.get('X-Camera-Archive-Receipt-Version') === '2' ? 4096 : 1024;
        const type = response.headers.get('X-Camera-Video-Type') || response.headers.get('Content-Type');
        if (initial && !type) throw new Error(cameraErrors.clipIncomplete);
        const declaredEnd = Number(response.headers.get('X-Camera-Run-End'));
        const nativeBorders = diagnostic && response.headers.get('X-Camera-Native-Borders');
        const windowEnd =
          continuous &&
          Number.isSafeInteger(declaredEnd) &&
          declaredEnd > batch.start + batch.duration &&
          declaredEnd - batch.start <= 300
            ? declaredEnd
            : batch.start + batch.duration;
        // Work in offsets from the first selected clip, before applying the
        // response's media compression. Independent windows restart at zero.
        const newOrigin = (batch.start - next.start + batchOffset - startOffset) / mediaSpeed;
        if (!initial) {
          const reason =
            !framed || type !== firstType
              ? 'type-mismatch'
              : batch.progressive && response.headers.get('X-Camera-Source-Clock') !== 'absolute'
                ? 'source-clock-unproven'
                : batchSpeed !== mediaSpeed
                  ? 'speed-mismatch'
                  : !/^\d{1,6}$/.test(offsetMs)
                    ? 'invalid-offset'
                    : !video.buffered.length
                      ? 'empty-buffer'
                      : Math.abs(newOrigin - video.buffered.end(video.buffered.length - 1)) > boundaryTolerance
                        ? 'buffer-boundary'
                        : undefined;
          if (reason) {
            diagnostic?.('join', { reason });
            await body.cancel();
            break;
          }
        }

        function extendProgress() {
          clip = { ...next, duration: windowEnd - next.start };
        }

        if (initial) {
          const sourceId = response.headers.get('X-Camera-Recording-Source');
          const view = windowUrl.searchParams.get('view');
          if (
            recording &&
            captureCamera &&
            view &&
            sourceId &&
            type &&
            type !== 'video/mp4' &&
            batchSpeed === 1 &&
            /^[a-f0-9-]{36}$/.test(sourceId)
          ) {
            captureSource = {
              camera: captureCamera,
              view,
              generation: sourceId,
              audio: /(?:flac|opus|mp4a)/i.test(type),
            };
          } else if (captureCamera && framesReported) {
            captureHint = 'הקטע הזה אינו זמין להקלטה מתוך הצפייה';
            recording?.render();
          }
          absoluteMediaClock = response.headers.get('X-Camera-Source-Clock') === 'absolute';
          watchFrames(
            controller.signal,
            absoluteMediaClock && response.headers.get('X-Camera-Archive-Media-Trial') === '1',
          );
          startOffset = batchOffset;
          mediaSpeed = batchSpeed;
          clientRate = batchClientRate;
          setPlaybackRate();
          extendProgress();
          if (type === 'video/mp4') {
            /** @type {Uint8Array<ArrayBuffer>[]} */
            const chunks = [];
            let size = 0;
            for await (const chunk of mediaChunks(body, framed, completion, receiptLimit, false, cameraErrors)) {
              size += chunk.length;
              if (size > 256 * 1024 * 1024) throw new Error(cameraErrors.clipTooLarge);
              chunks.push(chunk);
            }
            signal.throwIfAborted();
            const file = new Blob(chunks, { type });
            if (!file.size) throw new Error(cameraErrors.clipIncomplete);
            objectUrl = URL.createObjectURL(file);
            diagnostic?.('source', { speed: mediaSpeed, sourceAt: next.start + startOffset });
            video.src = objectUrl;
            if (continuous) completed = archiveBoundary(batch, windowEnd, offset, completion);
            break;
          }
          const Source = window.MediaSource || window.ManagedMediaSource;
          if (!type || !Source?.isTypeSupported(type)) throw new Error('הדפדפן אינו תומך בפורמט ההקלטה.');
          const opening = new Source();
          source = opening;
          const opened = waitForMedia(opening, 'sourceopen', signal);
          video.disableRemotePlayback = true;
          diagnostic?.('source', { speed: mediaSpeed, sourceAt: next.start + startOffset });
          if (Source === window.ManagedMediaSource) video.srcObject = opening;
          else {
            objectUrl = URL.createObjectURL(opening);
            video.src = objectUrl;
          }
          await opened;
          signal.throwIfAborted();
          buffer = opening.addSourceBuffer(type);
          firstType = type;
          opening.duration = Math.max(0.1, (windowEnd - next.start - startOffset) / mediaSpeed);
        }
        if (!source || !buffer) throw new Error(cameraErrors.clipIncomplete);

        const nextHeader = continuous ? response.headers.get('X-Camera-Next-Window') : null;
        let firstChunk = true;
        let incompatibleInit = false;
        /** @type {AsyncIterable<Uint8Array<ArrayBuffer>> | Uint8Array<ArrayBuffer>[]} */
        let chunks = mediaChunks(body, framed, completion, receiptLimit, Boolean(nextHeader) || !initial, cameraErrors);
        if (!initial && !batch.progressive) {
          /** @type {Uint8Array<ArrayBuffer>[]} */
          const held = [];
          let size = 0;
          /** @type {string | undefined} */
          let reason;
          try {
            for await (const chunk of chunks) {
              signal.throwIfAborted();
              size += chunk.length;
              if (size > provisionalLimit || (completion.bytes ?? 0) > provisionalLimit) {
                reason = 'probation-capacity';
                break;
              }
              held.push(chunk);
            }
            signal.throwIfAborted();
          } catch (error) {
            if (controller.signal.aborted) throw error;
            reason = probation?.aborted ? 'probation-deadline' : 'probation-interrupted';
          }
          reason ??= verifiedWindow(windowEnd, completion, batch, batchOffset);
          if (reason !== 'validated') {
            diagnostic?.('join', { reason });
            break;
          }
          chunks = held;
          signal = playbackSignal;
        }
        for await (const chunk of chunks) {
          signal.throwIfAborted();
          if (diagnostic) {
            consumedMediaBytes += chunk.length;
            const now = performance.now();
            if (now >= reportConsumptionAt) {
              diagnostic('consumed', { bytes: consumedMediaBytes });
              reportConsumptionAt = now + 1000;
            }
          }
          if (firstChunk) {
            firstChunk = false;
            if (initial) {
              if (nextHeader && chunk.length <= 64 * 1024) init = chunk.slice();
            } else {
              if (!identicalInit(init, chunk)) {
                incompatibleInit = true;
                diagnostic?.('join', { reason: 'init-mismatch' });
                break;
              }
              clientRate = clientRate && batchClientRate;
              buffer.timestampOffset = newOrigin;
              if (captureSource && captureEnd === undefined) captureEnd = newOrigin;
              extendProgress();
              source.duration = (windowEnd - next.start - startOffset) / mediaSpeed;
            }
          }
          await append(buffer, chunk, signal);
          signal.throwIfAborted();
          if (
            firstMediaMs === undefined &&
            buffer.buffered.length &&
            buffer.buffered.end(buffer.buffered.length - 1) > (initial ? 0 : newOrigin)
          ) {
            firstMediaMs = performance.now() - started;
          }
          if (!appendStarted) {
            appendStarted = true;
            diagnostic?.('append', { from: initial ? 0 : newOrigin });
            if (nativeBorders && batchSpeed === 1 && /^[1-9]\d{0,2}(,[1-9]\d{0,2}){0,298}$/.test(nativeBorders)) {
              const from = initial ? 0 : newOrigin;
              const offsets = nativeBorders.split(',').map(Number);
              if (
                offsets.every(
                  (value, index) => value > (offsets[index - 1] ?? batchOffset) && value < windowEnd - batch.start,
                )
              ) {
                diagnostic?.('native-borders', { borders: offsets.map(value => from + value - batchOffset) });
              }
            }
          }
          applySeek();
          controller.signal.throwIfAborted();
          resumeFilledGap();
          if (status.textContent === waitingMessage) showBufferedGap();
          playVideo();
          update();
        }
        signal.throwIfAborted();
        if (firstChunk || incompatibleInit) {
          if (firstChunk) diagnostic?.('join', { reason: 'no-media' });
          if (initial) throw new Error(cameraErrors.clipIncomplete);
          break;
        }

        const report = /** @type {import('./archive-coverage.js').Report | undefined} */ (
          /** @type {unknown} */ (completion.report)
        );
        diagnoseReceipt(completion.report, windowEnd, batchOffset);
        resumeFilledGap();
        if (
          report?.speed === 1 &&
          (report.maxGapMs > 750 ||
            (windowEnd - batch.start) * 1000 - report.lastMs > 1500 ||
            report.firstMs > (initial ? offset : 0) * 1000 + 1500)
        ) {
          status.textContent = 'המצלמה העבירה קטע חלקי או עם פערים.';
        }
        if (continuous) completed = archiveBoundary(batch, windowEnd, initial ? offset : 0, completion);
        previousFetchMs = performance.now() - started;
        const previousFirstMediaMs = firstMediaMs ?? previousFetchMs;
        const decision = nextWindow(nextHeader, windowEnd, completion, batch, batchOffset);
        diagnostic?.('terminal', { reason: completion.terminal ?? 'unframed' });
        diagnostic?.('window', { reason: decision.next && !init ? 'init-missing-or-too-large' : decision.reason });
        if (!completed?.verifiedEnd || !decision.next || !init) break;
        diagnostic?.('bytes', { bytes: completion.bytes ?? 0 });
        completion = undefined;
        while (
          decision.next.progressive &&
          (windowEnd - next.start - startOffset) / mediaSpeed - video.currentTime >
            archivePrefetchLead(previousFirstMediaMs) * video.playbackRate
        ) {
          await waitForMedia(video, ['timeupdate', 'ratechange', 'seeked'], controller.signal);
        }
        controller.signal.throwIfAborted();
        batch = decision.next;
        windowUrl = new URL(url);
        windowUrl.pathname = windowUrl.pathname.replace(/\d+$/, String(batch.start));
        windowUrl.searchParams.delete('offset');
      }
      controller.signal.throwIfAborted();
      streamFinished = true;
      if (source?.readyState === 'open') source.endOfStream();
      applySeek();
      controller.signal.throwIfAborted();
      playVideo();
      rejectUncoveredSeek();
    } catch (error) {
      if (request !== controller || controller.signal.aborted) return;
      const { name, message } = /** @type {Error} */ (error);
      diagnoseReceipt(completion?.report);
      diagnostic?.('terminal', {
        reason: completion?.terminal ?? (name === 'TimeoutError' ? 'timeout' : 'interrupted'),
      });
      streamFinished = true;
      completed = undefined;
      if (source?.readyState === 'open' && !buffer?.updating) {
        try {
          source.endOfStream();
        } catch {
          /* An append may be ending. */
        }
      }
      if (batch !== next && !appendStarted) retryAt = batch.start;
      controller.abort();
      if (!readyToPlay) {
        wantsPlay = false;
        renderIntent();
        prompt.textContent = 'ההקלטה לא נטענה';
      } else playVideo();
      status.textContent =
        name === 'TimeoutError'
          ? (cameraErrors.timedOut ?? message)
          : name === 'QuotaExceededError'
            ? 'מאגר הניגון מלא. נסו להפעיל מחדש מהנקודה הנוכחית.'
            : error instanceof TypeError
              ? (cameraErrors.clipIncomplete ?? message)
              : message;
      if (retryAt !== undefined) status.textContent += ' בסוף הקטע אפשר ללחוץ על נגן כדי לנסות שוב.';
      onFailure(status.textContent);
    } finally {
      // A header/setup failure can occur before a reader takes ownership.
      // Never wait for cancellation of a superseded source before settling UI.
      if (responseBody && !responseBody.locked) void responseBody.cancel().catch(() => {});
      if (request === controller) {
        if (completion) diagnostic?.('bytes', { bytes: completion.bytes ?? 0 });
        diagnostic?.('consumed', { bytes: consumedMediaBytes });
      }
    }
  }

  /** @param {number} instant */
  function seekBuffered(instant) {
    if (!clip || !request || request.signal.aborted || instant < clip.start || instant >= clip.start + clip.duration)
      return false;
    const offset = Math.min(instant - clip.start, clip.duration - 0.12);
    const target = (offset - startOffset) / mediaSpeed;
    const buffered = video.buffered;
    const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
    const covered = Array.from({ length: buffered.length }, (_, i) => i).some(
      i => target >= buffered.start(i) - 0.015 && target <= buffered.end(i) - 0.025,
    );
    if (!covered && (streamFinished || !buffered.length || target < end || target > end + 2 / mediaSpeed)) return false;
    retireCapture();
    clearTimeout(waitingTimer);
    clearTimeout(decoderRecovery?.timer);
    sourceGap = decoderRecovery = undefined;
    lastAutomaticRecovery = undefined;
    renderIntent();
    pendingSeek = offset;
    startNearby = false;
    rejectedSeek = scanRefilling = false;
    readyToPlay = false;
    reportedReady = false;
    waitForFirstFrame(request, clip.start + offset);
    invalidatePresentedFrame();
    if (!covered) pauseVideo();
    status.textContent = 'טוען את נקודת הזמן…';
    applySeek();
    update();
    return true;
  }

  listen(recoveryButton, 'click', () => {
    if (!clip) return;
    if (decoderRecovery) {
      // An eviction or append may change the available action between
      // rendering the button and the click. Never reinterpret a click as a skip.
      if (refreshDecoderRecovery()) return;
      const target = decoderRecovery.replay ? decoderRecovery.from : decoderRecovery.to;
      decoderRecovery = undefined;
      wantsPlay = true;
      if (!seekBuffered(clip.start + startOffset + target * mediaSpeed)) {
        wantsPlay = false;
        renderIntent();
        status.textContent = 'טווח ההמשך כבר אינו זמין במאגר. בחרו נקודת זמן או המשיכו מהמיקום הנוכחי.';
      }
      return;
    }
    if (sourceGap !== undefined) {
      const instant = clip.start + startOffset + sourceGap.to * mediaSpeed;
      wantsPlay = true;
      if (!seekBuffered(instant)) {
        sourceGap = undefined;
        renderIntent();
        onSeek(instant);
      }
      return;
    }
  });

  listen(playPause, 'click', () => {
    if (sharedPlaying !== undefined) {
      onTogglePlayback?.();
      return;
    }
    if ((video.ended || (!readyToPlay && request?.signal.aborted)) && clip) {
      wantsPlay = true;
      renderIntent();
      onSeek(retryAt ?? (video.ended && !continuous ? clip.start : clip.start + currentOffset()));
      return;
    }
    wantsPlay = !wantsPlay;
    renderIntent();
    if (!wantsPlay) {
      interruptDecoderRecovery();
      playbackDiagnostic('user-pause');
      scanRefilling = false;
      pauseVideo();
    } else if (readyToPlay) playVideo();
  });
  listen(sound, 'click', () => {
    soundOn = video.muted;
    autoplayMuted = false;
    syncSound();
    if (soundOn && wantsPlay && readyToPlay) playVideo();
  });
  function showBufferedGap() {
    if (
      !absoluteMediaClock ||
      !wantsPlay ||
      !readyToPlay ||
      video.seeking ||
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA ||
      sourceGap !== undefined ||
      decoderRecovery !== undefined
    )
      return;
    const range = Array.from({ length: video.buffered.length }, (_, index) => index).find(
      index => video.buffered.start(index) > video.currentTime + boundaryTolerance,
    );
    if (range === undefined || range === 0) return;
    const previousEnd = video.buffered.end(range - 1);
    if (
      video.currentTime < video.buffered.start(range - 1) ||
      previousEnd - video.currentTime > bufferedGapLookahead ||
      video.buffered.start(range) - previousEnd <= boundaryTolerance
    )
      return;
    pauseVideo();
    sourceGap = {
      from: previousEnd,
      to: video.buffered.start(range),
      cursor: video.currentTime,
      interrupted: document.hidden,
    };
    playbackDiagnostic('buffered-gap', { from: sourceGap.from, to: sourceGap.to });
    renderIntent();
    status.textContent = gapMessage;
  }

  function resumeFilledGap() {
    if (!request || request.signal.aborted) return;
    refreshDecoderRecovery();
    tryDecoderRecovery();
    if (
      !sourceGap ||
      document.hidden ||
      !readyToPlay ||
      video.seeking ||
      video.ended ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    )
      return;
    const { cursor, from, to, interrupted } = sourceGap;
    const at = video.currentTime;
    // Cover the paused position and both edges in the same buffered range.
    // Edge can stay in HAVE_CURRENT_DATA while paused even after the ranges
    // join. Try playing from that position without a seek or clock change.
    if (Math.abs(at - cursor) > 0.015 || !bufferedThrough(Math.min(at, from), Math.max(at, to))) return;
    sourceGap = undefined;
    if (interrupted) wantsPlay = false;
    if (status.textContent === gapMessage) status.textContent = '';
    playbackDiagnostic('buffered-gap-filled', { from, to });
    renderIntent();
    playVideo();
  }

  /** @param {number} from @param {number} to */
  function bufferedThrough(from, to) {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= from && ranges.end(i) > to) return true;
    }
    return false;
  }

  function refreshDecoderRecovery() {
    if (!decoderRecovery || decoderRecovery.phase) return false;
    const { from, to } = decoderRecovery;
    const replay = bufferedThrough(from, to);
    if (decoderRecovery.replay === replay) return false;
    decoderRecovery.replay = replay;
    decoderRecovery.action = replay ? 'נגן מהתמונה האחרונה' : decoderRecovery.contiguous ? undefined : 'דלג לטווח הבא';
    const seconds = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 }).format(to - from);
    status.textContent = replay
      ? 'אפשר לחדש מהתמונה האחרונה שהוצגה.'
      : decoderRecovery.contiguous
        ? 'הטווח כבר אינו זמין במאגר. בחרו שוב נקודת זמן.'
        : `הניגון נתקע. אפשר לדלג כ־${seconds} שניות לטווח הבא שבמאגר.`;
    renderIntent();
    return true;
  }

  function tryDecoderRecovery() {
    const recovery = decoderRecovery;
    if (
      !recovery?.replay ||
      recovery.phase ||
      recovery.interrupted ||
      !request ||
      request.signal.aborted ||
      !wantsPlay ||
      document.hidden ||
      video.seeking ||
      video.ended ||
      !readyToPlay ||
      Number(speed.value) > 1 ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      (lastAutomaticRecovery !== undefined && recovery.from <= lastAutomaticRecovery + 0.25) ||
      !bufferedThrough(recovery.from, recovery.to)
    )
      return;
    lastAutomaticRecovery = recovery.from;
    pauseVideo();
    recovery.phase = Math.abs(video.currentTime - recovery.from) > 0.015 ? 'seeking' : 'playing';
    status.textContent = recoveringMessage;
    renderIntent();
    playbackDiagnostic('decoder-recovery-start', { from: recovery.from, to: recovery.to });
    recovery.started = performance.now();
    recovery.timer = setTimeout(() => {
      if (decoderRecovery === recovery) interruptDecoderRecovery();
    }, 2200);
    if (recovery.phase === 'playing') {
      playVideo();
      return;
    }
    try {
      video.currentTime = recovery.from;
    } catch {
      interruptDecoderRecovery();
    }
  }

  function interruptDecoderRecovery() {
    if (!decoderRecovery) return;
    decoderRecovery.interrupted = true;
    if (!decoderRecovery.phase) return;
    clearTimeout(decoderRecovery.timer);
    decoderRecovery.phase = decoderRecovery.replay = undefined;
    pauseVideo();
    refreshDecoderRecovery();
    playbackDiagnostic('decoder-recovery-stopped', { from: decoderRecovery.from, to: decoderRecovery.to });
  }

  /** @param {AbortSignal} signal @param {boolean} monitorGaps */
  function watchFrames(signal, monitorGaps) {
    if (typeof video.requestVideoFrameCallback !== 'function') return;
    let frameCallback = 0;
    /** @type {{wall: number, media: number} | undefined} */
    let lastFrame;
    let revision = 0;
    function schedule() {
      const scheduledRevision = revision;
      frameCallback = video.requestVideoFrameCallback((now, frame) => {
        if (signal.aborted || scheduledRevision !== revision) return;
        if (readyToPlay && clip && !video.seeking && Number.isFinite(frame.mediaTime)) {
          lastFrame = { wall: now, media: frame.mediaTime };
          lastPresented = clip.start + startOffset + frame.mediaTime * mediaSpeed;
          if (captureSource && !document.hidden) {
            if (captureEnd !== undefined && frame.mediaTime >= captureEnd) retireCapture();
            else {
              const first = captureSource.mediaMs === undefined;
              captureSource.mediaMs = Math.max(0, Math.round(frame.mediaTime * 1000));
              if (first) recording?.render();
            }
          }
          if (decoderRecovery?.phase === 'playing' && frame.mediaTime > decoderRecovery.from + 0.015) {
            if (frame.mediaTime <= decoderRecovery.from + 0.25 && !video.paused && wantsPlay && !document.hidden) {
              clearTimeout(decoderRecovery.timer);
              playbackDiagnostic('decoder-recovered', {
                from: decoderRecovery.from,
                to: frame.mediaTime,
                elapsedMs: Math.round(now - (decoderRecovery.started ?? now)),
              });
              decoderRecovery = undefined;
              if (status.textContent === recoveringMessage) status.textContent = '';
              renderIntent();
            } else interruptDecoderRecovery();
          }
        }
        if (!signal.aborted && scheduledRevision === revision) schedule();
      });
    }
    function restart() {
      revision++;
      lastFrame = undefined;
      video.cancelVideoFrameCallback(frameCallback);
      schedule();
    }
    restartFrameWatch = restart;
    schedule();
    const monitor = setInterval(() => {
      const now = performance.now();
      if (
        document.hidden ||
        !wantsPlay ||
        !readyToPlay ||
        video.ended ||
        video.paused ||
        video.seeking ||
        sourceGap !== undefined ||
        decoderRecovery !== undefined ||
        Number(speed.value) > 1
      ) {
        lastFrame = undefined;
        return;
      }
      if (lastFrame === undefined || now - lastFrame.wall < 2000 / Math.min(1, video.playbackRate)) return;
      // The playback clock can advance past a frozen picture. Base explicit
      // recovery on the last presented frame, not that clock.
      const at = lastFrame.media;
      const continuation = Math.max(at + 0.4, video.currentTime);
      if (bufferedThrough(at, continuation)) {
        decoderRecovery = { from: at, to: continuation, contiguous: true };
        pauseVideo();
        refreshDecoderRecovery();
        tryDecoderRecovery();
        return;
      }
      // A stalled read with no subsequent buffer range can otherwise remain
      // in "waiting" for the entire multi-minute producer deadline.
      if (
        clip &&
        now - lastFrame.wall >= firstFrameDeadlineMs &&
        !streamFinished &&
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
        !Array.from({ length: video.buffered.length }, (_, i) => video.buffered.start(i)).some(
          start => start > at + boundaryTolerance,
        )
      ) {
        recoverRead(request, clip.start + startOffset + at * mediaSpeed, 'stream-stalled');
        return;
      }
      if (!monitorGaps || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      for (let i = 1; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        if (
          at < video.buffered.start(i - 1) ||
          at > video.buffered.end(i - 1) ||
          start <= at ||
          start - video.buffered.end(i - 1) <= boundaryTolerance ||
          video.buffered.end(i) - start < 0.15
        )
          continue;
        const to = start + 0.04;
        decoderRecovery = { from: at, to };
        playbackDiagnostic('decoder-stall', { from: at, to });
        pauseVideo();
        refreshDecoderRecovery();
        break;
      }
    }, 250);
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(monitor);
        clearTimeout(decoderRecovery?.timer);
        video.cancelVideoFrameCallback(frameCallback);
        if (restartFrameWatch === restart) restartFrameWatch = undefined;
      },
      { once: true },
    );
  }

  listen(video, 'seeking', () => {
    if (captureSource?.mediaMs !== undefined) retireCapture();
    if (sourceGap) sourceGap.interrupted = true;
    invalidatePresentedFrame();
  });
  listen(video, 'seeked', () => {
    if (decoderRecovery?.phase !== 'seeking' || request?.signal.aborted) return;
    const { from, to } = decoderRecovery;
    if (!wantsPlay || document.hidden || !bufferedThrough(from, to) || Math.abs(video.currentTime - from) > 0.08) {
      interruptDecoderRecovery();
      return;
    }
    decoderRecovery.phase = 'playing';
    playVideo();
  });
  for (const event of /** @type {const} */ (['timeupdate', 'play', 'pause', 'ended'])) listen(video, event, update);
  listen(video, 'timeupdate', keepReserve);
  listen(video, 'waiting', () => {
    if (Number(speed.value) > 1 && wantsPlay && readyToPlay && !streamFinished && !video.seeking) {
      // A queued waiting event may arrive after an append has already restored
      // future data. Do not pause a healthy decoder because of that old event.
      if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      showBufferedGap();
      if (sourceGap !== undefined) return;
      playbackDiagnostic('scan-buffering');
      scanRefilling = true;
      pauseVideo();
      status.textContent = slowScanMessage;
      return;
    }
    clearTimeout(waitingTimer);
    const waitingRequest = request;
    waitingTimer = setTimeout(() => {
      if (waitingRequest !== request || waitingRequest?.signal.aborted) return;
      showBufferedGap();
      if (wantsPlay && readyToPlay && !status.textContent && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        status.textContent = waitingMessage;
      }
    }, 450);
  });
  listen(video, 'canplay', resumeFilledGap);
  listen(video, 'playing', () => {
    scanRefilling = false;
  });
  for (const event of /** @type {const} */ (['playing', 'pause']))
    listen(video, event, () => {
      clearTimeout(waitingTimer);
      if (status.textContent === waitingMessage) status.textContent = '';
    });
  listen(video, 'ended', () => {
    if (!video.ended || !clip) return;
    retireCapture();
    let result = completed;
    completed = undefined;
    if (
      result?.verifiedEnd !== undefined &&
      (!readyToPlay ||
        video.seeking ||
        decoderRecovery ||
        lastPresented === undefined ||
        lastPresented < result.verifiedEnd - boundaryFrameLookback ||
        lastPresented > result.verifiedEnd + boundaryTolerance)
    ) {
      result = { unverified: true, nextCandidate: result.verifiedEnd };
    }
    if (result?.unverified) retryAt ??= clip.start + startOffset;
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
      wantsPlay = false;
      renderIntent();
      onStopped();
    }
  });
  listen(video, 'error', () => {
    if (!request || request.signal.aborted || !video.error) return;
    retireCapture();
    request.abort();
    wantsPlay = false;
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
    recording?.suspend();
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
      if (held === value) return;
      held = value;
      if (held) pauseVideo();
      else playVideo();
    },
    /** @param {boolean} value */
    set sharedRate(value) {
      sharedRate = value;
    },
    /** @param {boolean | undefined} value */
    set sharedPlaying(value) {
      sharedPlaying = value;
      renderIntent();
    },
    get rates() {
      return { continuous: continuousRate, clip: clipRate };
    },
    set rates(value) {
      continuousRate = value.continuous;
      clipRate = value.clip;
      speed.value = String(continuous ? continuousRate : clipRate);
      syncSound();
      setPlaybackRate();
    },
    /** @param {number} at */
    catchUp(at) {
      if (
        held ||
        !wantsPlay ||
        !readyToPlay ||
        !clip ||
        video.seeking ||
        video.ended ||
        sourceGap ||
        decoderRecovery ||
        at - (clip.start + currentOffset()) < 1.5
      )
        return;
      const target = (at - clip.start - startOffset) / mediaSpeed;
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
      request?.abort();
    },
    get presentedInstant() {
      return lastPresented;
    },
    get reading() {
      return Boolean(request && !request.signal.aborted && !streamFinished);
    },
    get intent() {
      return wantsPlay;
    },
    set intent(value) {
      wantsPlay = value;
      if (!wantsPlay) {
        interruptDecoderRecovery();
        pauseVideo();
      }
      renderIntent();
    },
    get sound() {
      return { enabled: soundOn, volume: video.volume };
    },
    set sound({ enabled, volume: level }) {
      soundOn = enabled;
      autoplayMuted = false;
      video.volume = level;
      volume.value = String(Math.round(level * 100));
      syncSound();
    },
    get instant() {
      return clip ? clip.start + currentOffset() : undefined;
    },
  };
}

// Opens and closes the pictures. `reconcile` starts one camera at a time, whenever a camera is wanted and may play.
import { refreshCatalog } from './live-catalog.js';
import {
  alternateLens,
  canStartPlayback,
  engineChoice,
  handoffRequired,
  isArchived,
  isDisplayed,
  isSuspended,
  samePhysical,
  usesNative,
  usesShared,
} from './live-choice.js';
import { controlTicket, releaseControl } from './live-focus.js';
import { reorder } from './live-order.js';
import { camerasOf, devices, liveTab, page, preferences } from './live-page.js';
import { liveSound, nativeStablePlaybackMs } from './live-policy.js';
import { recoverPlayback, retryAfter } from './live-recovery.js';
import { startLiveSession } from './live-session.js';
import {
  applyLiveQuality,
  closeTileActions,
  requestedLiveQuality,
  updateQuality,
  updateTile,
  updateToolbar,
} from './live-tile.js';
import { clearCatalogueWakeup, scheduleCatalogueRefresh } from './live-warmup.js';
import { createMsePlayer } from './mse-player.js';
import { addPlaybackTotals, finishFreeze, finishWatching, playbackMetrics } from './playback-metrics.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 * @typedef {import('./live-page.js').Attempt} Attempt
 * @typedef {import('./live-page.js').Player} Player
 * @typedef {import('./live-page.js').CameraStream} CameraStream
 */

const streamTimeout = 22000;
const directStreamTimeout = 25000;
const stalledTimeout = 8000;
const streamStartInterval = 160;
const steadyMediaMs = 2000;
let lastStreamStart = -Infinity;
/** @type {Promise<void> | undefined} */
let modulePromise;
let moduleAttempt = 0;

export function syncCameraSessions() {
  for (const camera of devices.values()) {
    if (isSuspended(camera) && camera.locating) {
      camera.locating.abort();
      camera.locating = undefined;
    }
    if (isSuspended(camera) && camera.player) {
      if (isArchived(camera)) holdLastFrame(camera);
      clearPlayback(camera, true);
    } else {
      const pauseForArchive = camera.id === page.archiveLiveId;
      if (camera.native && camera.player && camera.archivePaused !== pauseForArchive) {
        camera.archivePaused = pauseForArchive;
        if (pauseForArchive) camera.player.video.pause();
        else camera.player.resume();
      }
      updateTile(camera);
    }
  }
  reconcile();
}

/** @param {Camera} camera */
function holdLastFrame(camera) {
  const video = camera.player?.video;
  if (!video?.videoWidth || !video.videoHeight) return;
  const frame = document.createElement('canvas');
  frame.width = Math.min(640, video.videoWidth);
  frame.height = Math.round((frame.width * video.videoHeight) / video.videoWidth);
  frame.className = 'ptz-preview';
  frame.setAttribute('aria-hidden', 'true');
  try {
    frame.getContext('2d')?.drawImage(video, 0, 0, frame.width, frame.height);
  } catch {
    return;
  }
  camera.preview?.remove();
  camera.preview = frame;
  camera.layer.after(frame);
}

/** @param {Camera} camera */
function dropPreview(camera) {
  camera.preview?.remove();
  camera.preview = undefined;
  camera.zoom.release();
}

/** @param {Camera} camera */
export function updatePlaybackTimer(camera) {
  const session = camera.session;
  if (!session) return;
  if (camera.live || camera.archivePaused || camera.autoplayBlocked || !isDisplayed(camera)) session.setDeadline();
  else if (camera.stalled) session.setDeadline(stalledTimeout, 'playbackStalled');
  else session.setDeadline(camera.native ? directStreamTimeout : streamTimeout, 'initialFrameTimeout');
}

/** @param {Camera} camera */
export function clearPlayback(camera, preservePreview = false) {
  void camera.recording?.stop();
  camera.cancelMove();
  if (camera.live) {
    if (!camera.wanted && camera.features?.catalogWarmup) scheduleCatalogueRefresh(3500);
  }
  camera.liveSince = undefined;
  camera.talk.stop();
  const player = camera.player;
  if (player && camera.attempt) {
    camera.lastPlayback = playbackMetrics(camera);
    if (camera.playbackTotals) addPlaybackTotals(camera.playbackTotals, camera.lastPlayback);
  }
  camera.player = null;
  camera.native = false;
  camera.sharedNative = false;
  camera.archivePaused = false;
  camera.live = false;
  camera.stalled = false;
  camera.autoplayBlocked = false;
  camera.audioBlocked = false;
  const session = camera.session;
  camera.session = undefined;
  clearTimeout(camera.stableTimer);
  camera.stableTimer = undefined;
  if (!preservePreview) dropPreview(camera);
  if (!camera.preview) camera.zoom.release();
  session?.dispose();
  if (player) camera.talk.playerClosed(player);
  updateTile(camera);
}

function loadPlayer() {
  if (!modulePromise) {
    modulePromise = import('/engine/video-rtc.js?load=' + moduleAttempt)
      .then(({ VideoRTC }) => {
        customElements.define('camera-stream', VideoRTC);
      })
      .catch(error => {
        moduleAttempt++;
        modulePromise = undefined;
        throw error;
      });
  }
  return modulePromise;
}

/** @param {Camera} camera */
async function mountPlayback(camera) {
  const queuedAt = camera.queuedAt;
  camera.mounting = true;
  try {
    const native = usesNative(camera);
    const dual = native && usesShared(camera);
    const Mse = (native || mount || !camera.useWebRTC) && (window.ManagedMediaSource || window.MediaSource);
    if (mount && !Mse) {
      camera.wanted = false;
      camera.error = 'הדפדפן אינו תומך בנגן הווידאו דרך הרשת.';
      updateTile(camera);
      return;
    }
    if (!Mse) await loadPlayer();
    if (devices.get(camera.id) !== camera || !canStartPlayback(camera) || native !== usesNative(camera)) return;
    let ticket = camera.controlTicket;
    if (native && page.focusId === camera.id && handoffRequired(camera) && !ticket) {
      const controller = new AbortController();
      camera.controlOpening = controller;
      try {
        ticket = await controlTicket(camera, AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]));
      } catch {
        if (!controller.signal.aborted && camera.wanted && page.focusId === camera.id) {
          camera.error = 'ממתין לשחרור החיבור לצורך שליטה.';
          retryAfter(camera, 3000);
          updateTile(camera);
        }
        return;
      } finally {
        camera.controlOpening = undefined;
      }
    }
    if (
      devices.get(camera.id) !== camera ||
      !canStartPlayback(camera) ||
      native !== usesNative(camera) ||
      dual !== (native && usesShared(camera))
    ) {
      void releaseControl(camera, ticket);
      return;
    }
    camera.controlTicket = undefined;
    const startedAt = performance.now();
    const path = native ? 'xiaomi-mse' : Mse ? 'go2rtc-mse' : 'go2rtc-webrtc';
    const previous = camera.attempt;
    const totals = (camera.playbackTotals ??= {
      watchMs: 0,
      freezeMs: 0,
      freezeCount: 0,
      peakPendingBytes: 0,
      engineChanges: 0,
      failures: {},
    });
    if (previous && previous.path.startsWith('xiaomi') !== native) totals.engineChanges++;
    /** @type {Attempt} */
    const attempt = {
      path,
      queueMs: queuedAt === undefined ? null : Math.round(startedAt - queuedAt),
      attempts: (previous?.attempts ?? 0) + 1,
      firstFrameMs: null,
      freezeCount: 0,
      freezeMs: 0,
      stalledSince: null,
      watchMs: 0,
      playingSince: null,
      stalledMedia: null,
      reason: null,
    };
    camera.attempt = attempt;
    const quality = native ? requestedLiveQuality(camera) : undefined;
    attempt.quality = quality;
    const url =
      mount +
      '/stream?id=' +
      camera.id +
      '&tab=' +
      liveTab +
      (native
        ? '&engine=xiaomi&view=' +
          camera.owner +
          (ticket ? '&control=' + ticket : '') +
          (dual ? '&dual=1' : '') +
          (quality ? '&quality=' + quality : '')
        : page.canControl && Mse && camera.features?.go2rtcRecording
          ? '&view=' + camera.owner
          : '');
    camera.native = native;
    camera.sharedNative = dual;
    camera.desiredNative = native;
    /** @param {number} lastFrame */
    const whenStalled = lastFrame => {
      if (camera.player !== player || !camera.live) return;
      attempt.freezeCount++;
      attempt.stalledSince = lastFrame;
      attempt.stalledMedia = player.mediaAfter?.(lastFrame) ?? null;
      finishWatching(attempt, lastFrame);
      clearTimeout(camera.stableTimer);
      camera.stableTimer = undefined;
      camera.live = false;
      camera.stalled = true;
      updatePlaybackTimer(camera);
      updateTile(camera);
      updateToolbar();
    };
    const whenPlaying = () => {
      if (camera.player !== player) return;
      const now = performance.now();
      attempt.firstFrameMs ??= Math.round(now - startedAt);
      attempt.playingSince ??= now;
      page.firstLiveFrameMs ??= Math.round(now);
      if (!page.allStreams?.cancelled && page.allStreams?.remaining.delete(camera.id)) {
        const elapsed = Math.round(now - page.allStreams.startedAt);
        page.allStreams.firstMs ??= elapsed;
        if (!page.allStreams.remaining.size) page.allStreams.allMs = elapsed;
      }
      finishFreeze(attempt, now);
      camera.preview?.remove();
      camera.preview = undefined;
      camera.stalled = false;
      camera.autoplayBlocked = false;
      if (!camera.stableTimer && (camera.retries || camera.nativeRetries)) {
        camera.stableTimer = setTimeout(
          () => {
            camera.stableTimer = undefined;
            camera.retries = 0;
            camera.nativeRetries = 0;
          },
          camera.native ? nativeStablePlaybackMs : 8000,
        );
      }
      if (camera.live) return;
      camera.live = true;
      void applyLiveQuality(camera);
      camera.liveSince = now;
      if (camera.features?.catalogLiveTrial && camera.native && !camera.sharedNative) scheduleCatalogueRefresh(1800);
      if (camera.native) camera.talk.playing(player);
      camera.error = undefined;
      camera.networkWarning = undefined;
      updatePlaybackTimer(camera);
      updateTile(camera);
      updateToolbar();
    };
    /** @type {ReturnType<typeof startLiveSession<Player>>} */
    const session = startLiveSession({
      open(visible, recover) {
        if (Mse)
          return createMsePlayer(Mse, camera.layer, url, visible, recover, native, liveSound(camera, page.talkSoundId));
        const element = /** @type {CameraStream} */ (document.createElement('camera-stream'));
        element.mode = 'webrtc';
        element.pcConfig.iceServers = [];
        element.visibilityCheck = false;
        element.DISCONNECT_TIMEOUT = 0;
        element.resume = () => {
          if (element.video.paused) element.play();
        };
        camera.layer.append(element);
        try {
          element.video.controls = false;
          element.video.muted = !liveSound(camera, page.talkSoundId);
          element.src = url;
          return element;
        } catch (error) {
          try {
            element.ondisconnect();
          } finally {
            element.remove();
          }
          throw error;
        }
      },
      visible: () => isDisplayed(camera),
      frameVisible: () => camera.player === player && !camera.archivePaused && isDisplayed(camera),
      playing: whenPlaying,
      stalled: whenStalled,
      failed: failure => recoverPlayback(camera, player, failure),
      resized: () => updateQuality(camera),
      autoMuted() {
        if (!liveSound(camera, page.talkSoundId)) return;
        camera.audioBlocked = true;
        if (page.talkSoundId === camera.id) camera.talk.stop('הדפדפן חסם את שמע המצלמה');
        updateTile(camera);
      },
      blocked() {
        camera.autoplayBlocked = true;
        updatePlaybackTimer(camera);
        updateTile(camera);
      },
    });
    /** @type {Player} */
    const player = session.player;
    camera.player = player;
    camera.session = session;
    player.video.setAttribute('aria-label', camera.name);
    updateTile(camera);
  } catch {
    if (canStartPlayback(camera)) recoverPlayback(camera, camera.player);
  } finally {
    camera.mounting = false;
    reconcile();
  }
}

export function reconcile() {
  let queued = false;
  for (const camera of devices.values()) {
    if (camera.player && (!camera.wanted || !page.active || (!camera.catalogPending && alternateLens(camera)))) {
      clearPlayback(camera);
      updateTile(camera);
    } else {
      const displayed = isDisplayed(camera) && !camera.archivePaused;
      if (!displayed) {
        finishFreeze(camera.attempt);
        finishWatching(camera.attempt);
      } else if (!camera.displayed) {
        if (camera.stalled && camera.attempt) camera.attempt.stalledSince = performance.now();
        const now = performance.now();
        if (camera.live && camera.player?.mediaAfter?.(now - steadyMediaMs)) {
          // The stream went on while the tile was out of view, so its picture is
          // current. Calling it unconfirmed would flash the waiting state on every
          // room change; the frame watchdog still reports a picture that stops.
          if (camera.attempt) camera.attempt.playingSince ??= now;
          void applyLiveQuality(camera);
        } else if (camera.live) {
          // The next presented frame still has to confirm the picture, but an open
          // conversation is not closed because the page was out of view meanwhile.
          if (!camera.talk?.active()) camera.live = false;
          camera.session?.verifyFrame();
          updateTile(camera);
        }
        camera.player?.resume?.();
      }
      camera.displayed = displayed;
      updatePlaybackTimer(camera);
    }
    if (!camera.player && !camera.mounting && canStartPlayback(camera)) {
      camera.queuedAt ??= performance.now();
      queued = true;
    } else camera.queuedAt = undefined;
  }
  updateToolbar();
  if (page.queueTimer || !queued) return;

  page.queueTimer = setTimeout(
    () => {
      page.queueTimer = undefined;
      const eligible = camerasOf(page.order).filter(item => canStartPlayback(item) && !item.player && !item.mounting);
      const camera = eligible.find(isDisplayed) ?? eligible[0];
      if (camera) {
        lastStreamStart = performance.now();
        void mountPlayback(camera);
      }
      reconcile();
    },
    Math.max(0, streamStartInterval - (performance.now() - lastStreamStart)),
  );
}

/** @param {Camera} camera @param {boolean} wanted */
export function setWanted(camera, wanted, retry = false) {
  if (wanted && camera.catalogPending) return;
  if (
    wanted &&
    page.catalogueWarmup &&
    !page.catalogueWarmup.viaLive &&
    (page.catalogueWarmup.camera === camera || samePhysical(page.catalogueWarmup.camera, camera))
  )
    page.catalogueWarmup.controller.abort();
  if (!wanted && page.allStreams?.remaining.has(camera.id)) page.allStreams.cancelled = true;
  if (!wanted) {
    camera.controlOpening?.abort();
    void releaseControl(camera);
  }
  if (wanted !== camera.wanted || retry) {
    camera.locating?.abort();
    camera.locating = undefined;
    clearTimeout(camera.retryTimer);
    camera.retryTimer = undefined;
    camera.retries = 0;
    camera.nativeRetries = 0;
    camera.nativeFailed = false;
    camera.authAddressBlocked = false;
    camera.engineAuthBlocked = false;
    camera.engineRepairAttempted = false;
    camera.useWebRTC = false;
    camera.recoveryBlocked = false;
    camera.networkWarning = undefined;
    camera.error = undefined;
    if (!wanted) {
      camera.desiredNative = usesNative(camera);
      camera.soundEnabled = preferences.audioByDefault;
      dropPreview(camera);
    }
  }
  if (wanted && !camera.wanted) camera.soundEnabled = preferences.audioByDefault;
  camera.wanted = wanted;
  updateTile(camera);
}

export function syncPresentation() {
  for (const camera of devices.values()) {
    if (camera.catalogPending) continue;
    const choice = engineChoice(camera);
    const desired = choice.engine === 'xiaomi';
    if (camera.desiredNative !== desired) {
      camera.desiredNative = desired;
      camera.locating?.abort();
      camera.locating = undefined;
      clearTimeout(camera.retryTimer);
      camera.retryTimer = undefined;
      camera.recoveryBlocked = false;
      camera.authAddressBlocked = false;
      camera.engineAuthBlocked = false;
      camera.engineRepairAttempted = false;
      camera.retries = 0;
      camera.nativeRetries = 0;
      camera.error = undefined;
    }
    if (
      !camera.player ||
      (choice.reason !== 'groupGo2rtc' &&
        camera.native === desired &&
        camera.sharedNative === (desired && usesShared(camera)))
    )
      continue;
    if (camera.wanted) holdLastFrame(camera);
    clearPlayback(camera, true);
  }
  syncCameraSessions();
}
export function syncVisibility() {
  if (document.hidden) {
    reorder.cancel();
    closeTileActions();
  }
  clearTimeout(page.hiddenTimer);
  page.backgroundPaused = false;
  if (preferences.policy === 'economy' && document.hidden) {
    page.hiddenTimer = setTimeout(() => {
      if (!document.hidden || !page.active) return;
      page.backgroundPaused = true;
      syncCameraSessions();
    }, 60000);
  }
  syncCameraSessions();
  if (document.hidden) {
    page.catalogueWarmup?.controller.abort();
    clearCatalogueWakeup();
    clearTimeout(page.catalogRetry);
    page.catalogRetry = undefined;
  } else void refreshCatalog();
}

// Builds the card of one camera and joins its controls.
import { cameraMovement } from './camera-movement.js';
import { mountCameraCard } from './camera-shell.js';
import { bindFullscreen } from './fullscreen.js';
import {
  alternateLens,
  canMoveCamera,
  canUseNativeActions,
  samePhysical,
  usesNative,
  usesShared,
} from './live-choice.js';
import { cameraAngles, noAngles } from './live-angles.js';
import { requestFocus, toggleFullscreen } from './live-focus.js';
import { editPresentation, setPresentation } from './live-names.js';
import { cameraLayout, moveCamera, reorder, savePreferences } from './live-order.js';
import {
  devices,
  grid,
  liveQualityPreference,
  liveTab,
  page,
  pageView,
  preferences,
  selectedLenses,
  xiaomiGroups,
} from './live-page.js';
import { clearPlayback, reconcile, setWanted, syncPresentation, updatePlaybackTimer } from './live-player.js';
import { liveSound } from './live-policy.js';
import { deviceSettings } from './live-power.js';
import { bindLiveRecording, noRecording } from './live-recording.js';
import { discardTalkProbe, receiveTalkProbe } from './live-report.js';
import { openCardReview, syncCardReviewFullscreen } from './live-review.js';
import { bindLiveTalk, createTalkCoordinator, noTalk } from './live-talk.js';
import {
  applyLiveQuality,
  closeTileActions,
  talkState,
  updateQuality,
  updateSizeAvailability,
  updateTile,
} from './live-tile.js';
import { scheduleCatalogueRefresh } from './live-warmup.js';
import { bindPlaybackActivity } from './playback-controls.js';
import { mount } from './runtime.js';
import { attachZoom } from './video-zoom.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

const talkCoordinator = createTalkCoordinator();

export const observer = new IntersectionObserver(
  entries => {
    for (const entry of entries) {
      const camera = devices.get(/** @type {HTMLElement} */ (entry.target).dataset.id);
      if (camera) camera.inView = entry.isIntersecting;
    }
    reconcile();
    scheduleCatalogueRefresh(4000);
  },
  { threshold: 0.01 },
);

/**
 * @param {string} id
 * @param {string} name
 * @param {string} layoutId
 * @param {{alias?: string | undefined, room?: string | undefined}} presentation
 */
export function buildCard(id, name, layoutId, presentation) {
  // The rest is joined below, before anyone else can see this camera.
  const camera = /** @type {Camera} */ ({
    id,
    layoutId,
    sourceName: name.replaceAll('_', ' '),
    wanted: preferences.resumeSelection && preferences.selected.has(layoutId),
    live: false,
    inView: false,
    player: null,
    retries: 0,
    soundEnabled: preferences.audioByDefault,
    owner: crypto.randomUUID(),
    desiredNative: false,
    controlsLifetime: new AbortController(),
    moveState: { busy: false, status: '' },
    angleState: noAngles,
  });
  setPresentation(camera, presentation);
  const movement = cameraMovement(
    camera,
    () => canMoveCamera(camera),
    next => {
      camera.moveState = next;
      if (!camera.controlsLifetime.signal.aborted) updateTile(camera);
    },
  );
  const { cancel, ...angles } = cameraAngles(
    camera,
    () => canMoveCamera(camera),
    next => {
      camera.angleState = next;
      if (!camera.controlsLifetime.signal.aborted) updateTile(camera);
    },
    { mount },
  );
  camera.cancelMove = () => {
    movement.cancel();
    cancel();
  };
  camera.tile = mountCameraCard(
    grid,
    {
      id,
      name: camera.name,
      room: camera.room,
      hidden: !!page.focusId,
      canControl: page.canControl,
      talk: noTalk,
      recording: noRecording,
    },
    { ...cardActions(camera), press: movement.press, release: movement.release, angles },
  );
  const { card, screen, layer, timeline } = camera.tile;
  Object.assign(camera, { card, layer, timeline });
  camera.talk = bindTalk(camera);
  camera.recording = bindRecording(camera);
  camera.fullscreen = bindFullscreen(card, camera.tile.button('fullscreen'), active => {
    page.fullscreenId = active ? id : undefined;
    closeTileActions();
    updateSizeAvailability(camera);
    if (!page.active) return;
    if (active && !camera.wanted && !camera.review?.engaged) setWanted(camera, true);
    syncCardReviewFullscreen();
    syncPresentation();
  });
  const { signal } = camera.controlsLifetime;
  camera.zoom = attachZoom(screen, layer, () => camera.live, signal);
  bindPlaybackActivity(screen, { signal });
  observer.observe(card);
  return camera;
}

/** What the controls of the card do. @param {Camera} camera */
function cardActions(camera) {
  const { id } = camera;
  return {
    approachTimeline() {
      if (!camera.review || !page.cardReviews.has(camera.review))
        openCardReview(camera, camera.fullscreen.active)?.revealTimeline();
      scheduleCatalogueRefresh(400);
    },
    toggleTimeline() {
      openCardReview(camera, camera.fullscreen.active)?.toggleTimeline();
      scheduleCatalogueRefresh(400);
    },
    edit: () => editPresentation(camera),
    menu() {
      const wasOpen = page.tileActionsCamera === camera;
      closeTileActions();
      if (wasOpen) return;
      page.tileActionsCamera = camera;
      camera.tile.update({ menuOpen: true });
    },
    settings() {
      closeTileActions(true);
      deviceSettings.open(camera);
    },
    size() {
      reorder.cancel();
      if (preferences.large.has(camera.layoutId)) preferences.large.delete(camera.layoutId);
      else preferences.large.add(camera.layoutId);
      savePreferences('large');
      updateTile(camera);
      cameraLayout.update();
    },
    fullscreen: () => toggleFullscreen(camera),
    async focus() {
      await camera.fullscreen.close(false);
      void requestFocus(id);
    },
    /** @param {number} offset */
    reorder: offset => moveCamera(id, offset),
    play: () => togglePlayback(camera),
    retry() {
      if (camera.catalogPending) return;
      setWanted(camera, true, true);
      syncPresentation();
    },
    switchEngine: () => switchGroupEngine(camera),
    /** @param {import('./live-quality-preference.js').LiveQuality} value */
    quality(value) {
      if (!liveQualityPreference.setCamera(camera.layoutId, value))
        pageView.update({ issue: 'איכות הצפייה שנבחרה לא נשמרה בדפדפן.' });
      updateQuality(camera);
      void applyLiveQuality(camera, true);
    },
    sound() {
      if (page.talkSoundId !== undefined || (camera.catalogPending && !liveSound(camera, page.talkSoundId))) return;
      camera.soundEnabled = !liveSound(camera, page.talkSoundId);
      camera.audioBlocked = false;
      updateTile(camera);
      if (camera.soundEnabled) camera.player?.resume();
    },
    talk: () => camera.talk.press(),
    record: () => void camera.recording.press(),
    download: () => camera.recording.download(),
  };
}

/** @param {Camera} camera */
function bindTalk(camera) {
  const { id } = camera;
  return bindLiveTalk(
    camera,
    talk => camera.tile.update({ talk }),
    listening => {
      if (listening) {
        if (page.talkSoundId !== id) devices.get(page.talkSoundId)?.talk.stop();
        page.talkSoundId = id;
        camera.audioBlocked = false;
      } else if (page.talkSoundId === id) page.talkSoundId = undefined;
      for (const tile of devices.values()) updateTile(tile);
    },
    () => {
      if (!canUseNativeActions(camera) || !camera.native || !camera.player || !camera.wanted) return;
      clearPlayback(camera, true);
      setWanted(camera, true, true);
      reconcile();
    },
    () => talkState(camera).ready,
    talkCoordinator,
    {
      consume() {
        const mode = page.talkProbeMode;
        page.talkProbeMode = 'off';
        pageView.update({ talkProbe: page.talkProbeMode });
        discardTalkProbe();
        return mode === '20' ? 20 : mode === '40' ? 40 : undefined;
      },
      received: receiveTalkProbe,
    },
    mount,
    {
      prepare() {
        if (!talkState(camera).opensCamera) return false;
        void camera.fullscreen.close(false).then(() => requestFocus(id));
        return true;
      },
    },
  );
}

/** @param {Camera} camera */
function bindRecording(camera) {
  return bindLiveRecording(camera, recording => camera.tile.update({ recording }), liveTab, {
    mount,
    source: () =>
      (page.canControl && page.active && camera.live && !camera.archivePaused && camera.player?.recordingSource) ||
      undefined,
    includeAudio: () => page.recordAudio,
    unavailable() {
      if (!page.canControl || (!camera.features?.liveRecording && !camera.features?.go2rtcRecording)) return;
      if (!camera.wanted) return 'הפעילו את השידור כדי להקליט';
      if (!camera.live) return 'ממתין לשידור';
      if (!camera.native && !camera.features?.go2rtcRecording) return 'הקלטה זמינה בחיבור Xiaomi ישיר';
      return 'המדיה בשידור הזה אינה זמינה להקלטה';
    },
  });
}

/** @param {Camera} camera */
function switchGroupEngine(camera) {
  if (!canUseNativeActions(camera)) return;
  const group = camera.features?.group;
  if (!group) return;
  if (xiaomiGroups.has(group)) xiaomiGroups.delete(group);
  else {
    xiaomiGroups.set(group, camera.id);
    selectedLenses.set(group, camera.id);
    setWanted(camera, true, true);
  }
  syncPresentation();
}

/** @param {Camera} camera */
function togglePlayback(camera) {
  if (camera.catalogPending) {
    if (!camera.wanted) return;
    camera.focusAutoplay = false;
    setWanted(camera, false);
    if (preferences.resumeSelection) savePreferences();
    reconcile();
    return;
  }
  if (camera.autoplayBlocked && camera.player) {
    camera.autoplayBlocked = false;
    camera.player.resume();
    updatePlaybackTimer(camera);
    updateTile(camera);
    return;
  }
  camera.focusAutoplay = false;
  const play = alternateLens(camera) || !camera.wanted;
  if (camera.features?.group && usesNative(camera) && !usesShared(camera))
    selectedLenses.set(camera.features.group, camera.id);
  setWanted(camera, play, play);
  for (const other of devices.values()) if (samePhysical(camera, other)) updateTile(other);
  if (preferences.resumeSelection) savePreferences();
  reconcile();
}

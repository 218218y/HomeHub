// Builds the card of one camera and joins its controls.
import { bindFullscreen } from './archive-presentation.js';
import { mountLivePlayback, mountLiveQuality } from './camera-shell.js';
import { cameraMovement } from './camera-tools.js';
import {
  alternateLens,
  canMoveCamera,
  canUseNativeActions,
  samePhysical,
  usesNative,
  usesShared,
} from './live-choice.js';
import { requestFocus, toggleFullscreen } from './live-focus.js';
import { editPresentation, setPresentation } from './live-names.js';
import { cameraLayout, moveCamera, reorder, savePreferences } from './live-order.js';
import {
  devices,
  liveQualityPreference,
  liveTab,
  page,
  preferences,
  selectedLenses,
  templateOf,
  xiaomiGroups,
} from './live-page.js';
import { clearPlayback, reconcile, setWanted, syncPresentation, updatePlaybackTimer } from './live-player.js';
import { liveSound } from './live-policy.js';
import { deviceSettings } from './live-power.js';
import { bindLiveRecording } from './live-recording.js';
import { discardTalkProbe, receiveTalkProbe } from './live-report.js';
import { openCardReview, syncCardReviewFullscreen } from './live-review.js';
import { settings } from './live-settings.js';
import { bindLiveTalk, createTalkCoordinator } from './live-talk.js';
import { applyLiveQuality, closeTileActions, updateQuality, updateSizeAvailability, updateTile } from './live-tile.js';
import { scheduleCatalogueRefresh } from './live-warmup.js';
import { bindPlaybackActivity } from './playback-controls.js';
import { mount } from './runtime.js';
import { attachZoom } from './video-zoom.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

const template = templateOf('camera-template');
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
  const card = /** @type {HTMLElement} */ (template.content.firstElementChild?.cloneNode(true));
  /** @param {string} selector */
  const part = selector => /** @type {HTMLElement} */ (card.querySelector(selector));
  /** @type {NodeListOf<HTMLButtonElement>} */
  const actions = card.querySelectorAll('[data-action]');
  // The controls are bound below, before anyone else can see this camera.
  const camera = /** @type {Camera} */ ({
    id,
    layoutId,
    sourceName: name.replaceAll('_', ' '),
    card,
    wanted: preferences.resumeSelection && preferences.selected.has(layoutId),
    live: false,
    inView: false,
    player: null,
    retries: 0,
    soundEnabled: preferences.audioByDefault,
    owner: crypto.randomUUID(),
    desiredNative: false,
    layer: part('.video-layer'),
    timeline: part('.archive-timeline-trigger'),
    actionPanel: part('.tile-actions'),
    controlsLifetime: new AbortController(),
    moveState: { busy: false, status: '' },
    buttons: Object.fromEntries(Array.from(actions, item => [item.dataset.action, item])),
  });
  card.dataset.id = id;
  camera.actionPanel.id = 'camera-actions-' + id;
  camera.buttons.more.setAttribute('aria-controls', camera.actionPanel.id);
  camera.buttons.more.addEventListener('click', () => {
    const wasOpen = page.tileActionsCamera === camera;
    closeTileActions();
    if (!wasOpen) {
      page.tileActionsCamera = camera;
      camera.actionPanel.hidden = false;
      camera.buttons.more.setAttribute('aria-expanded', 'true');
    }
  });
  camera.buttons.settings.addEventListener('click', () => {
    closeTileActions(true);
    deviceSettings.open(camera);
  });
  const movement = cameraMovement(
    camera,
    () => canMoveCamera(camera),
    next => {
      camera.moveState = next;
      if (!camera.controlsLifetime.signal.aborted) updateTile(camera);
    },
  );
  camera.cancelMove = movement.cancel;
  camera.playbackView = mountLivePlayback(card, {
    toggle: () => togglePlayback(camera),
    retry() {
      if (camera.catalogPending) return;
      setWanted(camera, true, true);
      syncPresentation();
    },
    switchEngine: () => switchGroupEngine(camera),
    move: direction => void movement.move(direction),
    toggleSound() {
      if (page.talkSoundId !== undefined || (camera.catalogPending && !liveSound(camera, page.talkSoundId))) return;
      camera.soundEnabled = !liveSound(camera, page.talkSoundId);
      camera.audioBlocked = false;
      updateTile(camera);
      if (camera.soundEnabled) camera.player?.resume();
    },
  });
  camera.quality = mountLiveQuality(part('.tile-quality'), {
    initial: liveQualityPreference.valueFor(layoutId),
    signal: camera.controlsLifetime.signal,
    change(value) {
      liveQualityPreference.setCamera(camera.layoutId, value);
      updateQuality(camera);
      void applyLiveQuality(camera, true);
    },
  });
  camera.talk = bindLiveTalk(
    camera,
    part('.talk-status'),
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
    () => page.canControl && canUseNativeActions(camera),
    talkCoordinator,
    {
      consume() {
        const mode = page.talkProbeMode;
        page.talkProbeMode = 'off';
        settings.update({ talkProbe: page.talkProbeMode });
        discardTalkProbe();
        return mode === '20' ? 20 : mode === '40' ? 40 : undefined;
      },
      received: receiveTalkProbe,
    },
    mount,
    {
      prepare() {
        if (!camera.features?.talkWideband || page.focusId === id) return false;
        void camera.fullscreen.close(false).then(() => requestFocus(id));
        return true;
      },
    },
  );
  setPresentation(camera, presentation);
  const { buttons } = camera;
  if (!page.canControl) buttons.edit.removeAttribute('aria-haspopup');
  const timeline = camera.timeline;
  timeline.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse') return;
    if (page.cardReview?.camera !== camera)
      openCardReview(camera, camera.fullscreen.active, { passive: true })?.revealTimeline();
    if (page.cardReview?.camera === camera) scheduleCatalogueRefresh(400);
  });
  timeline.addEventListener('click', () => {
    openCardReview(camera, camera.fullscreen.active)?.toggleTimeline();
    scheduleCatalogueRefresh(400);
  });
  camera.recording = bindLiveRecording(camera, liveTab, {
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
  camera.fullscreen = bindFullscreen(card, buttons.fullscreen, active => {
    page.fullscreenId = active ? id : undefined;
    closeTileActions();
    updateSizeAvailability(camera);
    if (!page.active) return;
    if (active && !camera.wanted && !camera.review?.engaged) setWanted(camera, true);
    syncCardReviewFullscreen();
    syncPresentation();
  });
  buttons.edit.addEventListener('click', () => editPresentation(camera));
  const screen = /** @type {HTMLElement} */ (camera.layer.parentElement);
  camera.zoom = attachZoom(screen, camera.layer, () => camera.live, camera.controlsLifetime.signal);
  bindPlaybackActivity(screen, { signal: camera.controlsLifetime.signal });
  screen.addEventListener('dblclick', event => {
    if (/** @type {Element} */ (event.target).closest('button, .ptz-controls, .tile-quality, .archive-overlay')) return;
    event.preventDefault();
    void toggleFullscreen(camera);
  });
  buttons.size.addEventListener('click', () => {
    reorder.cancel();
    if (preferences.large.has(camera.layoutId)) preferences.large.delete(camera.layoutId);
    else preferences.large.add(camera.layoutId);
    savePreferences();
    updateTile(camera);
    cameraLayout.update();
  });
  buttons.focus.addEventListener('click', async () => {
    await camera.fullscreen.close(false);
    void requestFocus(id);
  });
  buttons.fullscreen.addEventListener('click', () => void toggleFullscreen(camera));
  buttons.previous.addEventListener('click', () => moveCamera(id, -1));
  buttons.next.addEventListener('click', () => moveCamera(id, 1));
  observer.observe(card);
  return camera;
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

// The live camera page: joins its parts to the page and to the browser.
import { watchArchives } from './archive-presence.js';
import { decodeInventoryPreview } from './camera-inventory.js';
import { watchControl } from './camera-role.js';
import { applyCatalogRows, inventoryReader, refreshCatalog } from './live-catalog.js';
import { alternateLens, engineChoice, isDisplayed } from './live-choice.js';
import { releaseControl, requestFocus, setFocus } from './live-focus.js';
import { editor, refreshPresentation } from './live-names.js';
import { renderOrder, roomOrder, savePreferences } from './live-order.js';
import {
  camerasOf,
  devices,
  liveQualityPreference,
  page,
  pageView,
  preferences,
  qualityStorage,
  savedCatalog,
} from './live-page.js';
import {
  clearPlayback,
  reconcile,
  setWanted,
  syncCameraSessions,
  syncPresentation,
  syncVisibility,
} from './live-player.js';
import { deviceSettings, powerConfirmation } from './live-power.js';
import { liveQualityKey } from './live-quality-preference.js';
import { discardTalkProbe } from './live-report.js';
import { archive, closeCardReviews, syncCardReviewFullscreen } from './live-review.js';
import { refreshLiveQualityPreferences, serviceCheck, settingsActions } from './live-settings.js';
import { closeTileActions, compactCameraGrid, updateSizeAvailability, updateTile } from './live-tile.js';
import { clearCatalogueWakeup, scheduleCatalogueRefresh } from './live-warmup.js';
import { mount } from './runtime.js';

if (mount && page.canControl)
  watchControl(() => {
    page.canControl = false;
    powerConfirmation.close();
    deviceSettings.close();
    pageView.update({ canControl: false });
    for (const camera of devices.values()) {
      camera.talk.stop();
      camera.cancelMove();
      updateTile(camera);
    }
  });
watchArchives(groups => {
  if (groups.size === page.otherArchives.size && [...groups].every(group => page.otherArchives.has(group))) return;
  page.otherArchives = groups;
  syncCameraSessions();
  scheduleCatalogueRefresh(1800);
});

compactCameraGrid.addEventListener('change', () => {
  for (const camera of devices.values()) updateSizeAvailability(camera);
});

setInterval(refreshPresentation, 5000);

window.addEventListener('storage', event => {
  if (event.storageArea !== qualityStorage || (event.key !== liveQualityKey && event.key !== null)) return;
  // Read the latest record rather than an older queued storage event.
  try {
    if (qualityStorage && liveQualityPreference.sync(qualityStorage.getItem(liveQualityKey)))
      refreshLiveQualityPreferences();
  } catch {
    /* Keep the current view usable. */
  }
});
/** Back to all the cameras, before a choice that is about all of them. */
function leaveFocus() {
  page.focusRequest?.abort();
  if (page.focusId) setFocus(undefined);
}

function startAll() {
  leaveFocus();
  page.allStreams = undefined;
  for (const camera of devices.values()) setWanted(camera, true);
  const available = camerasOf(page.order).filter(camera => engineChoice(camera).available);
  const eligible = available.filter(camera => !alternateLens(camera));
  const remaining = new Set(eligible.filter(camera => !camera.live).map(camera => camera.id));
  page.allStreams = {
    startedAt: performance.now(),
    requested: page.order.length,
    eligible: eligible.length,
    remaining,
    cancelled: false,
    alternates: available.length - eligible.length,
    firstMs: remaining.size === eligible.length ? null : 0,
    allMs: remaining.size ? null : 0,
  };
  for (const camera of devices.values()) updateTile(camera);
  if (preferences.resumeSelection) savePreferences();
  reconcile();
}

function stopAll() {
  page.focusRequest?.abort();
  closeCardReviews();
  for (const camera of devices.values()) {
    camera.focusAutoplay = false;
    setWanted(camera, false);
  }
  if (preferences.resumeSelection) savePreferences();
  reconcile();
}

/** @param {string} name */
function chooseRoom(name) {
  if (name === page.roomFilter) return;
  page.roomFilter = name;
  leaveFocus();
  renderOrder();
  syncPresentation();
}

/** @param {number} offset */
function moveFocus(offset) {
  const ids = roomOrder();
  void requestFocus(ids[ids.indexOf(page.focusId ?? '') + offset]);
}

function retryDirect() {
  const camera = devices.get(page.focusId);
  if (!camera) return;
  setWanted(camera, true, true);
  syncPresentation();
}

pageView.update({
  actions: {
    ...settingsActions,
    room: chooseRoom,
    startAll,
    stopAll,
    refresh: () => void refreshCatalog(),
    leaveFocus,
    moveFocus,
    retryDirect,
  },
});
document.addEventListener('visibilitychange', syncVisibility);
window.addEventListener('focus', () => {
  for (const review of page.cardReviews) review.checkCache();
  for (const camera of devices.values()) {
    if (isDisplayed(camera) && !camera.archivePaused) camera.player?.resume?.();
  }
});
for (const type of ['pointerdown', 'focusin'])
  document.addEventListener(type, event => {
    if (
      page.tileActionsCamera &&
      event.target instanceof Element &&
      !page.tileActionsCamera.card.contains(event.target.closest('.tile-action-stack'))
    )
      closeTileActions();
  });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && page.tileActionsCamera) {
    event.preventDefault();
    closeTileActions(true);
  }
  if (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    page.focusId &&
    !page.fullscreenId &&
    !archive.active &&
    !document.querySelector('dialog[open], :popover-open')
  )
    setFocus(undefined);
});
window.addEventListener('pagehide', () => {
  page.active = false;
  closeTileActions();
  deviceSettings.close();
  editor?.close();
  pageView.closeSettings();
  serviceCheck.cancel();
  page.playbackRequest?.abort();
  page.playbackRequest = undefined;
  pageView.update({ playbackBusy: false });
  discardTalkProbe();
  inventoryReader.cancel();
  powerConfirmation.close();
  page.catalogueWarmup?.controller.abort();
  clearCatalogueWakeup();
  closeCardReviews();
  page.focusRequest?.abort();
  for (const camera of devices.values()) {
    void camera.fullscreen.close(false);
    camera.recording.suspend();
    camera.controlOpening?.abort();
    void releaseControl(camera);
  }
  if (page.allStreams?.remaining.size) page.allStreams.cancelled = true;
  clearTimeout(page.hiddenTimer);
  clearTimeout(page.catalogRetry);
  page.catalogRetry = undefined;
  clearTimeout(page.queueTimer);
  page.queueTimer = undefined;
  for (const camera of devices.values()) {
    clearTimeout(camera.retryTimer);
    camera.locating?.abort();
    camera.locating = undefined;
    camera.retryTimer = undefined;
    camera.displayed = false;
    if (camera.player) clearPlayback(camera);
  }
});
window.addEventListener('pageshow', event => {
  page.active = true;
  if (event.persisted) {
    for (const camera of devices.values()) camera.recording.resume();
    syncCardReviewFullscreen();
    syncVisibility();
  }
});
if (savedCatalog) {
  try {
    applyCatalogRows(decodeInventoryPreview(JSON.parse(savedCatalog)), undefined, true);
  } catch {
    /* The current catalogue remains authoritative. */
  }
}
void refreshCatalog().then(() => {
  if (!page.canControl || !location.hash.startsWith('#schedules?')) return;
  const id = new URLSearchParams(location.hash.slice(11)).get('device');
  const camera = id && devices.get(id);
  if (camera && camera.features?.settings) deviceSettings.open(camera);
});

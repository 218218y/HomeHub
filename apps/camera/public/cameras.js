// The live camera page: joins its parts to the page and to the browser.
import { watchArchives } from './archive-presence.js';
import { decodeInventoryPreview } from './camera-inventory.js';
import { watchControl } from './camera-role.js';
import { applyCatalogRows, inventoryReader, refreshCatalog } from './live-catalog.js';
import { alternateLens, engineChoice, isDisplayed } from './live-choice.js';
import { releaseControl, requestFocus, setFocus } from './live-focus.js';
import { editor, refreshPresentation } from './live-names.js';
import { renderOrder, roomNavigation, roomOrder, savePreferences } from './live-order.js';
import {
  byId,
  camerasOf,
  devices,
  dialog,
  grid,
  liveQualityPreference,
  page,
  preferences,
  qualityStorage,
} from './live-page.js';
import {
  clearPlayback,
  reconcile,
  setWanted,
  syncCameraSessions,
  syncPresentation,
  syncVisibility,
} from './live-player.js';
import { deviceSettings } from './live-power.js';
import { liveQualityKey } from './live-quality-preference.js';
import { discardTalkProbe } from './live-report.js';
import { archive, closeCardReview, syncCardReviewFullscreen } from './live-review.js';
import { refreshLiveQualityPreferences, serviceCheck, settings } from './live-settings.js';
import { closeTileActions, compactCameraGrid, updateSizeAvailability, updateTile } from './live-tile.js';
import { clearCatalogueWakeup, scheduleCatalogueRefresh } from './live-warmup.js';
import { mount } from './runtime.js';

if (mount && page.canControl)
  watchControl(() => {
    page.canControl = false;
    const confirmation = dialog('camera-power-confirm');
    if (confirmation.open) confirmation.close('cancel');
    deviceSettings.close();
    byId('edit-camera-guide').hidden = true;
    settings.update({ canControl: false });
    for (const camera of devices.values()) {
      camera.talk?.stop();
      camera.cancelMove?.();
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

roomNavigation.addEventListener('click', event => {
  /** @type {HTMLElement | null} */
  const tab = /** @type {Element} */ (event.target).closest('button[data-room]');
  const room = tab?.dataset.room;
  if (room === undefined || room === page.roomFilter) return;
  page.roomFilter = room;
  page.focusRequest?.abort();
  if (page.focusId) setFocus(undefined);
  renderOrder();
  syncPresentation();
});
if (!page.canControl) byId('edit-camera-guide').hidden = true;
grid.dataset.columns = preferences.columns;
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
byId('start-all').addEventListener('click', () => {
  page.focusRequest?.abort();
  if (page.focusId) setFocus(undefined);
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
});
byId('stop-all').addEventListener('click', () => {
  page.focusRequest?.abort();
  closeCardReview();
  for (const camera of devices.values()) {
    camera.focusAutoplay = false;
    setWanted(camera, false);
  }
  if (preferences.resumeSelection) savePreferences();
  reconcile();
});
byId('leave-focus').addEventListener('click', () => {
  page.focusRequest?.abort();
  setFocus(undefined);
});
byId('focus-previous').addEventListener('click', () => {
  const ids = roomOrder();
  void requestFocus(ids[ids.indexOf(page.focusId ?? '') - 1]);
});
byId('focus-next').addEventListener('click', () => {
  const ids = roomOrder();
  void requestFocus(ids[ids.indexOf(page.focusId ?? '') + 1]);
});
byId('retry-direct').addEventListener('click', () => {
  const camera = devices.get(page.focusId);
  if (!camera) return;
  setWanted(camera, true, true);
  syncPresentation();
});
byId('refresh').addEventListener('click', refreshCatalog);
byId('try-again').addEventListener('click', refreshCatalog);
document.addEventListener('visibilitychange', syncVisibility);
window.addEventListener('focus', () => {
  page.cardReview?.checkCache();
  for (const camera of devices.values()) {
    if (isDisplayed(camera) && !camera.archivePaused) camera.player?.resume?.();
  }
});
for (const type of ['pointerdown', 'focusin'])
  document.addEventListener(type, event => {
    if (
      page.tileActionsCamera &&
      event.target instanceof Element &&
      event.target.closest('.tile-action-stack') !== page.tileActionsCamera.actionPanel.parentElement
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
    !document.querySelector('dialog[open]')
  )
    setFocus(undefined);
});
window.addEventListener('pagehide', () => {
  page.active = false;
  closeTileActions();
  deviceSettings.close();
  editor?.close();
  settings.close();
  serviceCheck.cancel();
  page.playbackRequest?.abort();
  page.playbackRequest = undefined;
  settings.update({ playbackBusy: false });
  discardTalkProbe();
  inventoryReader.cancel();
  if (dialog('camera-power-confirm').open) dialog('camera-power-confirm').close('cancel');
  page.catalogueWarmup?.controller.abort();
  clearCatalogueWakeup();
  closeCardReview();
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
if (grid.dataset.cachedCatalog) {
  try {
    const cameras = decodeInventoryPreview(JSON.parse(grid.dataset.cachedCatalog));
    applyCatalogRows(cameras, undefined, true);
  } catch {
    /* The current catalogue remains authoritative. */
  }
  delete grid.dataset.cachedCatalog;
}
void refreshCatalog();

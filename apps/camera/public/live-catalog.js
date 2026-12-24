// The list of cameras from the server, and the cards that follow it.
import { cameraLayoutId, createInventoryReader, inventoryChanges, orderCameraInventory } from './camera-inventory.js';
import { buildCard, observer } from './live-card.js';
import { canUseNativeActions, engineChoice } from './live-choice.js';
import { releaseControl, setFocus } from './live-focus.js';
import { editor, presentationConflict, setPresentation, updateShortcutChoices } from './live-names.js';
import { renderOrder, reorder, savePreferences } from './live-order.js';
import {
  button,
  byId,
  cameraPower,
  camerasOf,
  devices,
  liveQualityPreference,
  page,
  preferences,
  selectedLenses,
  shortcut,
  templateOf,
  xiaomiGroups,
} from './live-page.js';
import { clearPlayback, reconcile, syncPresentation } from './live-player.js';
import { archive, closeCardReview, syncCardReviewFullscreen } from './live-review.js';
import { settings } from './live-settings.js';
import { closeTileActions, updateTile } from './live-tile.js';
import { scheduleCatalogueRefresh } from './live-warmup.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 * @typedef {import('./live-page.js').CameraRow} CameraRow
 */

export const inventoryReader = createInventoryReader(mount, undefined, cameraLayoutId(shortcut) ? shortcut : undefined);
let catalogNeedsRefresh = false;
let catalogIssue = '';

/** @param {CameraRow[]} cameras @param {import('./camera-inventory.js').Inventory['sources']} sources */
export function applyCatalogRows(cameras, sources, preview = false) {
  if (shortcut) cameras = cameras.filter(camera => (camera.layoutId ?? camera.id) === shortcut);
  reorder.cancel();
  const previousOrder = page.order.length ? camerasOf(page.order).map(camera => camera.layoutId) : preferences.order;
  const changes = inventoryChanges([...devices.values()], cameras, sources);
  for (const camera of camerasOf(changes.pending)) setCatalogPending(camera, true);
  for (const camera of camerasOf(changes.removed)) {
    const { id } = camera;
    if (page.tileActionsCamera === camera) closeTileActions();
    observer.unobserve(camera.card);
    camera.locating?.abort();
    camera.controlOpening?.abort();
    camera.cancelMove();
    void releaseControl(camera);
    archive.closeCamera(camera);
    editor?.close(id);
    clearTimeout(camera.retryTimer);
    clearPlayback(camera);
    if (page.cardReview?.camera === camera) closeCardReview();
    void camera.fullscreen.close(false);
    camera.review?.dispose();
    camera.controlsLifetime.abort();
    camera.playbackView.dispose();
    camera.card.remove();
    devices.delete(id);
  }
  for (const row of cameras) {
    const { id, name, layoutId = id, alias, room, membership, go2rtcAvailable, go2rtcConfigured, features } = row;
    if (id !== layoutId && preferences.large.delete(id)) preferences.large.add(layoutId);
    let camera = devices.get(id);
    if (!camera) {
      camera = buildCard(id, name, layoutId, { alias, room });
      camera.card.hidden = !!page.focusId;
      devices.set(id, camera);
    } else {
      if (camera.layoutId !== layoutId) {
        camera.layoutId = layoutId;
        camera.quality.setValue(liveQualityPreference.valueFor(layoutId));
      }
      camera.sourceName = name.replaceAll('_', ' ');
      setPresentation(camera, { alias, room });
    }
    camera.membership = membership;
    camera.go2rtcAvailable = go2rtcAvailable;
    camera.go2rtcConfigured = go2rtcConfigured;
    if (page.inventoryAvailable) {
      if (page.cardReview?.camera === camera && (!features?.recordings || camera.features?.group !== features.group))
        closeCardReview();
      camera.features = features;
      if (features?.power && !cameraPower.get(features.group)?.busy) {
        if (features.powerPending) cameraPower.set(features.group, { on: null });
        else if (typeof features.poweredOff === 'boolean')
          cameraPower.set(features.group, { on: !features.poweredOff });
        else cameraPower.delete(features.group);
      }
    }
    setCatalogPending(camera, preview || changes.pendingRows.has(id));
  }
  page.order = orderCameraInventory(
    [...devices.values()],
    previousOrder,
    cameras.map(row => row.id),
  );
  renderOrder();
  updateShortcutChoices();
  byId('empty').hidden = !!page.order.length;
}

/** @param {Camera} camera @param {boolean} pending */
function setCatalogPending(camera, pending) {
  const changed = camera.catalogPending !== pending;
  camera.catalogPending = pending;
  camera.card.toggleAttribute('data-catalog-pending', pending);
  camera.timeline.hidden = !canUseNativeActions(camera) || !camera.features?.recordings;
  if (!canUseNativeActions(camera)) {
    camera.cancelMove();
    camera.talk.stop();
    archive.closeCamera(camera);
    if (page.cardReview?.camera === camera) closeCardReview();
    camera.controlOpening?.abort();
    void releaseControl(camera);
  }
  if (pending && changed) {
    camera.locating?.abort();
    camera.locating = undefined;
    clearTimeout(camera.retryTimer);
    camera.retryTimer = undefined;
  }
  updateTile(camera);
}

/** @param {string} message */
export function reportCatalogIssue(message) {
  if (message === catalogIssue) return;
  catalogIssue = message;
  if (!message) return;
  const stack = byId('catalog-status');
  if (Array.from(stack.querySelectorAll('.toast-copy')).some(item => item.textContent === message)) return;
  if (stack.childElementCount >= 4) stack.firstElementChild?.remove();
  const content = templateOf('catalog-notice-template').content.firstElementChild;
  const notice = /** @type {HTMLElement} */ (content?.cloneNode(true));
  notice.querySelector('button')?.addEventListener('click', () => notice.remove());
  stack.append(notice);
  /** @type {HTMLElement} */ (notice.querySelector('.toast-copy')).textContent = message;
}

export async function refreshCatalog() {
  if (page.refreshing || !page.active) return;
  clearTimeout(page.catalogRetry);
  page.catalogRetry = undefined;
  page.refreshing = true;
  button('refresh').disabled = true;
  let cancelled = false;
  try {
    cancelled =
      (await inventoryReader.read(
        4500,
        ({ cameras, presentationIssue, go2rtcAvailable, inventoryAvailable: inventoryReady, sources }) => {
          page.catalogReadyMs ??= Math.round(performance.now());
          const previouslyAvailable = new Set(
            [...devices.values()].filter(camera => engineChoice(camera).available).map(camera => camera.id),
          );
          page.inventoryAvailable = inventoryReady;
          settings.update({
            recordAudioAvailable:
              page.canControl &&
              inventoryReady &&
              cameras.some(
                camera =>
                  camera.features?.liveRecording ||
                  camera.features?.go2rtcRecording ||
                  camera.features?.archiveRecording,
              ),
          });
          catalogNeedsRefresh = !go2rtcAvailable || !page.inventoryAvailable;
          page.catalogOrder = cameras.map(camera => camera.id);
          applyCatalogRows(cameras, sources);
          for (const group of selectedLenses.keys())
            if (![...devices.values()].some(camera => camera.features?.group === group)) selectedLenses.delete(group);
          for (const [group, id] of xiaomiGroups)
            if (devices.get(id)?.features?.group !== group) xiaomiGroups.delete(group);
          if (page.order.length && !catalogNeedsRefresh) savePreferences();
          for (const camera of devices.values()) {
            if (!previouslyAvailable.has(camera.id) && engineChoice(camera).available && camera.retryTimer) {
              clearTimeout(camera.retryTimer);
              camera.retryTimer = undefined;
            }
          }
          syncCardReviewFullscreen();
          syncPresentation();
          page.presentationRevision++;
          reportCatalogIssue(
            presentationIssue === 'presentationConflict'
              ? presentationConflict
              : presentationIssue === 'presentationInvalid'
                ? 'חלק מהגדרות שמות המצלמות והחדרים פגומות. הקובץ המקורי נשמר.'
                : presentationIssue === 'presentationUnreadable'
                  ? 'קובץ שמות המצלמות והחדרים אינו נגיש.'
                  : !go2rtcAvailable
                    ? 'go2rtc אינו זמין כרגע.'
                    : !page.inventoryAvailable
                      ? 'פרטי חיבור Xiaomi אינם זמינים כרגע.'
                      : '',
          );
          if (page.focusId && !devices.has(page.focusId)) setFocus(undefined);
          byId('empty').hidden = !!page.order.length;
          byId('empty-title').textContent = catalogNeedsRefresh
            ? 'רשימת המצלמות אינה זמינה במלואה'
            : 'אין ערוצים מוגדרים';
          byId('empty-detail').textContent = catalogNeedsRefresh
            ? 'נסו לרענן את הרשימה לאחר שהשירותים יהיו זמינים.'
            : 'לאחר הגדרת מצלמות, רעננו את הרשימה.';
        },
      )) === 'cancelled';
  } catch {
    catalogNeedsRefresh = true;
    page.inventoryAvailable = false;
    settings.update({ recordAudioAvailable: false });
    page.focusRequest?.abort();
    reorder.cancel();
    for (const camera of devices.values()) setCatalogPending(camera, true);
    reportCatalogIssue(page.order.length ? 'רשימת המצלמות לא התעדכנה.' : '');
    byId('empty').hidden = !!page.order.length;
    byId('empty-title').textContent = 'רשימת המצלמות אינה זמינה';
    byId('empty-detail').textContent = 'הפעילו את Start.cmd במחשב ונסו שוב.';
  } finally {
    byId('try-again').hidden = false;
    page.refreshing = false;
    if (page.active && !document.hidden)
      page.catalogRetry = setTimeout(refreshCatalog, cancelled ? 0 : catalogNeedsRefresh ? 15000 : 45000);
    reconcile();
    scheduleCatalogueRefresh(4000);
  }
}

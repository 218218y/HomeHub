// Recordings that are watched on the live page, on the card of the camera or in the window of the archive.
import { claimArchive } from './archive-presence.js';
import { bindCardReview } from './camera-card-review.js';
import { createArchive } from './camera-tools.js';
import { canUseNativeActions, samePhysical } from './live-choice.js';
import { releaseControl } from './live-focus.js';
import { devices, dialog, page, preferences, templateOf } from './live-page.js';
import { syncCameraSessions } from './live-player.js';
import { updateToolbar } from './live-tile.js';
import { scheduleCatalogueRefresh } from './live-warmup.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

export const archive = createArchive(
  dialog('camera-archive'),
  (/** @type {Camera | undefined} */ camera) => {
    const group = camera?.features?.group;
    if (page.archiveGroup === group) return;
    page.archiveGroup = group;
    page.archiveLiveId = camera?.native && camera.live && !camera.sharedNative ? camera.id : undefined;
    claimArchive(page.archiveGroup);
    syncCameraSessions();
    if (!group) scheduleCatalogueRefresh(1800);
  },
  camera => {
    if (page.archiveLiveId !== camera.id) return;
    page.archiveLiveId = undefined;
    syncCameraSessions();
  },
);

export function closeCardReview() {
  const review = page.cardReview;
  if (!review) return;
  page.cardReview = undefined;
  review.close();
}

/** @param {Camera} camera @param {boolean} fullscreen */
export function openCardReview(camera, fullscreen, { passive = false } = {}) {
  if (!page.active || !camera?.features?.recordings || !canUseNativeActions(camera) || archive.active) return;
  if (page.cardReview?.camera !== camera) {
    if (passive && page.cardReview?.engaged) return;
    closeCardReview();
    page.cardReview = camera.review ??= bindCardReview(camera, cardReviewHost);
    page.cardReview.open(fullscreen);
  } else page.cardReview.setFullscreen(fullscreen);
  return page.cardReview;
}

export function syncCardReviewFullscreen() {
  const camera = devices.get(page.fullscreenId);
  if (!camera || !openCardReview(camera, true, { passive: true })) page.cardReview?.setFullscreen(false);
}

/** @type {Parameters<typeof bindCardReview<Camera>>[1]} */
const cardReviewHost = {
  get template() {
    return templateOf('camera-archive-template');
  },
  zoomMode: camera =>
    camera.id === page.fullscreenId
      ? 'fullscreen'
      : !page.fullscreenId && camera.id === page.focusId
        ? 'focus'
        : 'page',
  siblings: camera => [...devices.values()].filter(item => samePhysical(camera, item)),
  cancelFocusRequest: () => page.focusRequest?.abort(),
  releaseControl: camera => releaseControl(camera, camera.controlTicket, true),
  defaultVolume: () => preferences.volume / 100,
  warmingUp: camera => page.catalogueWarmup?.camera === camera,
  phaseChanged: updateToolbar,
  scheduleCatalogueRefresh,
  claim(group) {
    page.archiveGroup = group;
    claimArchive(group);
    syncCameraSessions();
  },
  holds: group => page.archiveGroup === group,
  release() {
    page.archiveGroup = undefined;
    claimArchive(undefined);
    if (page.active) syncCameraSessions();
  },
  browse(camera) {
    closeCardReview();
    void archive.open(camera, () => canUseNativeActions(camera) && devices.get(camera.id) === camera);
  },
};

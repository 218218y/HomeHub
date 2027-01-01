// Recordings that are watched on the live page, on the card of the camera or in the window of the archive.
import { createArchive } from './archive-dialog.js';
import { claimArchives } from './archive-presence.js';
import { bindCardReview } from './camera-card-review.js';
import { mountCardWorkspace } from './camera-shell.js';
import { canUseNativeActions, samePhysical, shownIn } from './live-choice.js';
import { releaseControl } from './live-focus.js';
import { byId, devices, page, preferences } from './live-page.js';
import { syncCameraSessions } from './live-player.js';
import { updateToolbar } from './live-tile.js';
import { scheduleCatalogueRefresh } from './live-warmup.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

export const archive = createArchive(byId('camera-archive-controls'), {
  recordAudio: page.canControl ? () => page.recordAudio : undefined,
  setCamera(/** @type {Camera | undefined} */ camera) {
    const group = camera?.features?.group;
    holdCardReviews();
    if (page.archiveGroup === group) return;
    page.archiveGroup = group;
    page.archiveLiveId = camera?.native && camera.live && !camera.sharedNative ? camera.id : undefined;
    if (camera) closeSiblingReviews(camera);
    announceArchives();
    syncCameraSessions();
    if (!group) scheduleCatalogueRefresh(1800);
  },
  releaseLive(camera) {
    if (page.archiveLiveId !== camera.id) return;
    page.archiveLiveId = undefined;
    syncCameraSessions();
  },
});

/** Tells the other tabs which cameras this page holds for their recordings. */
function announceArchives() {
  const groups = [page.archiveGroup, ...[...page.cardReviews].map(review => review.group)];
  claimArchives(groups.filter(group => group !== undefined));
}

/** The recordings on the cards wait while the window of the archive covers them. */
function holdCardReviews() {
  for (const review of page.cardReviews) review.hold(archive.active);
}

/** Back to the live picture of this camera. @param {Camera} camera */
export function closeCardReview(camera) {
  if (camera.review && page.cardReviews.delete(camera.review)) camera.review.close();
}

export function closeCardReviews() {
  for (const { camera } of [...page.cardReviews]) closeCardReview(camera);
}

/** The lenses of one camera share its connection, so only one of them can show a recording. @param {Camera} camera */
function closeSiblingReviews(camera) {
  for (const { camera: other } of [...page.cardReviews])
    if (other !== camera && samePhysical(camera, other)) closeCardReview(other);
}

/**
 * Every camera keeps its own recording until it is sent back to live. A timeline that only lies over
 * a live picture gives its place to the next one, unless its list is being read.
 * @param {Camera} camera @param {boolean} fullscreen
 */
export function openCardReview(camera, fullscreen) {
  if (!page.active || !camera?.features?.recordings || !canUseNativeActions(camera) || archive.active) return;
  const review = (camera.review ??= bindCardReview(camera, cardReviewHost));
  if (page.cardReviews.has(review)) review.setFullscreen(fullscreen);
  else {
    for (const open of [...page.cardReviews]) if (!open.engaged && !open.loading) closeCardReview(open.camera);
    page.cardReviews.add(review);
    review.open(fullscreen);
  }
  return review;
}

export function syncCardReviewFullscreen() {
  const camera = devices.get(page.fullscreenId);
  const shown = camera && openCardReview(camera, true);
  for (const review of page.cardReviews) if (review !== shown) review.setFullscreen(false);
}

/** @type {Parameters<typeof bindCardReview<Camera>>[1]} */
const cardReviewHost = {
  mount,
  workspace: mountCardWorkspace,
  zoomMode: shownIn,
  recordAudio: page.canControl ? () => page.recordAudio : undefined,
  siblings: camera => [...devices.values()].filter(item => samePhysical(camera, item)),
  cancelFocusRequest: () => page.focusRequest?.abort(),
  releaseControl: camera => releaseControl(camera, camera.controlTicket, true),
  defaultVolume: () => preferences.volume / 100,
  warmingUp: camera => page.catalogueWarmup?.camera === camera,
  phaseChanged: updateToolbar,
  scheduleCatalogueRefresh,
  claim(camera) {
    closeSiblingReviews(camera);
    announceArchives();
    syncCameraSessions();
  },
  release() {
    announceArchives();
    if (page.active) syncCameraSessions();
  },
  browse(camera) {
    closeCardReview(camera);
    void archive.open(camera, () => canUseNativeActions(camera) && devices.get(camera.id) === camera);
    holdCardReviews();
  },
};

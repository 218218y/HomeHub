// Rules of the live page: which engine a camera uses, whether it may play now, and what holds it. They change nothing.
import { cameraPower, camerasOf, devices, page, preferences, selectedLenses, xiaomiGroups } from './live-page.js';
import { exclusiveLens, groupLocationInProgress, liveEngine, suspendLive } from './live-policy.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

/** @param {Camera} camera */
export function isArchived(camera) {
  const group = camera.features?.group;
  if (group === undefined) return false;
  if (group === page.archiveGroup || page.otherArchives.has(group)) return true;
  return [...page.cardReviews].some(review => review.group === group);
}

/** @param {Camera} camera */
export function isSuspended(camera) {
  const solo = devices.get(page.fullscreenId || page.focusId);
  return suspendLive({
    archiveOwner: camera.id === page.archiveLiveId,
    archived: isArchived(camera),
    conflictingDevice: Boolean(
      solo && camera !== solo && usesNative(solo) && !usesShared(solo) && samePhysical(camera, solo),
    ),
    // An open conversation keeps its camera while the page is in the background.
    policy: preferences.policy,
    background: page.backgroundPaused && !camera.talk?.active(),
    reviewing: page.archiveGroup !== undefined,
    otherControl: Boolean(page.focusId && solo && camera !== solo),
  });
}

/** @param {Camera} camera @param {Camera} other */
export function samePhysical(camera, other) {
  return camera.features?.group && camera.features.group === other.features?.group;
}

/** @param {Camera} camera */
function groupPreference(camera) {
  return xiaomiGroups.has(camera.features?.group) ? 'xiaomi' : preferences.engine;
}

/** @param {Camera} camera */
export function wantsNative(camera) {
  return groupPreference(camera) === 'xiaomi' || page.focusId === camera.id;
}

/** @param {Camera} camera */
function exclusiveTalkFocus(camera) {
  const focused = devices.get(page.focusId);
  return focused?.features?.talkWideband === true && samePhysical(camera, focused);
}

/** @param {Camera} camera */
export function engineChoice(camera, control = page.focusId === camera.id) {
  if (camera.catalogPending)
    return { engine: camera.player ? (camera.native ? 'xiaomi' : 'go2rtc') : preferences.engine, available: false };
  const peers = [...devices.values()].filter(other => other !== camera && samePhysical(camera, other));
  const preference = groupPreference(camera);
  return liveEngine({
    preference,
    control,
    supported: page.inventoryAvailable
      ? Boolean(camera.features?.direct && (window.ManagedMediaSource || window.MediaSource))
      : undefined,
    useGroupGo2rtc:
      preference === 'xiaomi' &&
      !xiaomiGroups.has(camera.features?.group) &&
      !exclusiveTalkFocus(camera) &&
      !usesShared(camera) &&
      peers.length > 0 &&
      camera.go2rtcAvailable &&
      peers.every(other => other.go2rtcAvailable),
    go2rtcAvailable: camera.go2rtcAvailable,
    go2rtcConfigured: camera.go2rtcConfigured,
    groupGo2rtcConfigured:
      peers.some(other => other.go2rtcConfigured === true) ||
      (peers.every(other => other.go2rtcConfigured === false) ? false : null),
  });
}

/** @param {Camera} camera */
export function usesShared(camera) {
  return (
    groupPreference(camera) === 'xiaomi' &&
    preferences.dualView &&
    camera.features?.sharedLive === true &&
    !exclusiveTalkFocus(camera)
  );
}

/** @param {Camera} camera */
export function usesNative(camera) {
  return engineChoice(camera).engine === 'xiaomi';
}

/** @param {Camera} camera */
export function alternateLens(camera) {
  if (!camera.features?.group || !usesNative(camera) || usesShared(camera)) return false;
  const peers = camerasOf(page.order).filter(other => samePhysical(camera, other) && usesNative(other));
  if (peers.length < 2) return false;
  const selected = exclusiveLens(peers, selectedLenses.get(camera.features.group), page.fullscreenId || page.focusId);
  return selected && selected !== camera;
}

/** @param {Camera} camera */
export function engineNotice(camera) {
  const shared = engineChoice(camera).reason === 'shared' ? ' · מצלמה מרובת ערוצים' : '';
  return shared + (camera.features?.missingFromAccount ? ' · חסרה ברשימת החשבון' : '');
}

/** @param {ReturnType<typeof engineChoice>} choice */
export function engineIssue({ engine, reason, available }) {
  if (available) return '';
  if (reason === 'groupGo2rtc') return 'העדשה אינה מוגדרת ב־go2rtc. אפשר להעביר את המצלמה ל־Xiaomi.';
  if (engine === 'go2rtc') return 'השידור דרך go2rtc אינו זמין כרגע.';
  return reason === 'unsupported'
    ? 'חיבור Xiaomi אינו זמין לערוץ זה. אפשר לבחור go2rtc בהגדרות.'
    : 'פרטי השידור הישיר אינם זמינים כרגע.';
}

/** @param {Camera} camera */
export function canUseNativeActions(camera) {
  return !camera.catalogPending && page.inventoryAvailable;
}

/** @param {Camera} camera */
export function canMoveCamera(camera) {
  return (
    page.canControl &&
    page.active &&
    !document.hidden &&
    canUseNativeActions(camera) &&
    camera.features?.move &&
    camera.native &&
    camera.live &&
    !camera.archivePaused &&
    !camera.card.classList.contains('archive-handoff')
  );
}

/** How much of the page the picture has. @param {Camera} camera @returns {'page' | 'focus' | 'fullscreen'} */
export function shownIn(camera) {
  if (camera.id === page.fullscreenId) return 'fullscreen';
  return !page.fullscreenId && camera.id === page.focusId ? 'focus' : 'page';
}

/** @param {Camera} camera */
export const matchesRoom = camera => !page.roomFilter || camera.room === page.roomFilter;

/** @param {Camera} camera */
function isPlaybackContextActive(camera) {
  const soloId = page.fullscreenId || page.focusId;
  return !document.hidden && (soloId ? soloId === camera.id : matchesRoom(camera));
}

/** @param {Camera} camera */
export function isDisplayed(camera) {
  return (
    isPlaybackContextActive(camera) && (page.fullscreenId === camera.id || page.focusId === camera.id || camera.inView)
  );
}

/** @param {Camera} camera */
export function canStartPlayback(camera) {
  const power = cameraPower.get(camera.features?.group);
  if (
    power?.busy ||
    power?.on === false ||
    power?.on === null ||
    (!power && (camera.features?.poweredOff || camera.features?.powerPending))
  )
    return false;
  return (
    camera.wanted &&
    !camera.recoveryBlocked &&
    !camera.retryTimer &&
    !camera.locating &&
    !groupLocationInProgress(camera, [...devices.values()]) &&
    !isArchived(camera) &&
    !isSuspended(camera) &&
    !alternateLens(camera) &&
    page.active &&
    isPlaybackContextActive(camera) &&
    engineChoice(camera).available
  );
}

/** @param {Camera} camera */
export function handoffRequired(camera) {
  return canUseNativeActions(camera) && camera.features?.move && engineChoice(camera, false).engine === 'go2rtc';
}

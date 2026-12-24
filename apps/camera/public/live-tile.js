// Shows the state of one camera on its card, and of all of them in the toolbar.
import { readJson } from './bounded-json.js';
import {
  alternateLens,
  canMoveCamera,
  canUseNativeActions,
  engineChoice,
  engineIssue,
  engineNotice,
  isArchived,
  isSuspended,
  usesNative,
  wantsNative,
} from './live-choice.js';
import { roomOrder } from './live-order.js';
import {
  button,
  byId,
  cameraPower,
  camerasOf,
  devices,
  liveTab,
  page,
  preferences,
  shortcut,
  xiaomiGroups,
} from './live-page.js';
import { liveSound } from './live-policy.js';
import { supportsLiveTalk } from './live-talk.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

export const compactCameraGrid = matchMedia('(max-width: 560px)');

/** @param {HTMLButtonElement} button @param {string} name */
function icon(button, name) {
  button.querySelector('use')?.setAttribute('href', mount + '/assets/icons.svg#' + name);
}

/** @param {HTMLButtonElement} button @param {string} text */
export function label(button, text, name = '') {
  button.title = text;
  button.setAttribute('aria-label', name ? text + ' – ' + name : text);
}

/** @param {Camera} camera */
export function updateQuality(camera) {
  const { player, quality } = camera;
  const video = player?.video;
  const dimensions =
    camera.live && video?.videoWidth && video.videoHeight ? `${video.videoWidth}×${video.videoHeight}` : '';
  const requested = player ? camera.attempt?.quality : undefined;
  quality.render({
    dimensions,
    requested,
    original: camera.features?.originalHighProfile,
    pending: requested && requested !== requestedLiveQuality(camera),
    applying: Boolean(camera.attempt?.qualityApplying),
    failed: Boolean(camera.attempt?.qualityError && camera.attempt.qualityError === requestedLiveQuality(camera)),
    available: Boolean(
      page.canControl &&
      camera.features?.liveQuality &&
      (player ? camera.native : usesNative(camera)) &&
      !camera.catalogPending &&
      !camera.card.classList.contains('archive-handoff'),
    ),
  });
}

/** @param {Camera} camera */
export function requestedLiveQuality(camera) {
  if (!camera.features?.liveQuality) return;
  if (camera.quality.value !== 'auto') return camera.quality.value;
  const width = camera.layer.clientWidth * Math.min(2, window.devicePixelRatio || 1);
  return width > 0 && width <= 520 && page.focusId !== camera.id && page.fullscreenId !== camera.id ? 'low' : 'high';
}

/** @param {Camera} camera */
export async function applyLiveQuality(camera, retry = false) {
  const attempt = camera.attempt,
    player = camera.player;
  if (
    !page.canControl ||
    !attempt ||
    !player ||
    !camera.native ||
    !camera.live ||
    camera.archivePaused ||
    camera.catalogPending ||
    camera.card.classList.contains('archive-handoff')
  )
    return;
  if (retry) attempt.qualityError = undefined;
  const desired = requestedLiveQuality(camera);
  if (
    !desired ||
    (desired === attempt.quality && !attempt.qualityUnknown) ||
    attempt.qualityApplying ||
    attempt.qualityError === desired
  )
    return;
  attempt.qualityApplying = true;
  updateQuality(camera);
  try {
    const signal = AbortSignal.timeout(12000);
    const response = await fetch(mount + '/api/devices/' + camera.id + '/quality', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'quality' },
      body: JSON.stringify({ view: camera.owner, tab: liveTab, quality: desired }),
      signal,
    });
    const reply = response.ok
      ? /** @type {{sent?: unknown} | null} */ (await readJson(response, signal, 64 * 1024))
      : undefined;
    if (reply?.sent !== true) throw new Error('quality command rejected');
    if (camera.player === player && camera.attempt === attempt) {
      attempt.quality = desired;
      attempt.qualityUnknown = false;
      attempt.qualityError = undefined;
    }
  } catch {
    if (camera.player === player && camera.attempt === attempt) {
      attempt.qualityError = desired;
      attempt.qualityUnknown = true;
    }
  } finally {
    attempt.qualityApplying = false;
    if (camera.player === player && camera.attempt === attempt) {
      updateQuality(camera);
      // Collapse rapid selections to the latest requested profile.
      if (requestedLiveQuality(camera) !== desired) void applyLiveQuality(camera);
    }
  }
}

/** @param {Camera} camera */
export function updateTile(camera) {
  camera.recording?.render();
  const { card, buttons, name, wanted, player, live } = camera;
  const power = cameraPower.get(camera.features?.group);
  const off = power?.on === false || (!power && camera.features?.poweredOff === true);
  const powerPending = power?.on === null || (!power && camera.features?.powerPending);
  buttons.settings.hidden = !(page.canControl && canUseNativeActions(camera) && camera.features?.power);
  const choice = engineChoice(camera);
  const pausedLens = alternateLens(camera);
  const groupBlocked = choice.reason === 'groupGo2rtc';
  const error = camera.error || (wanted && !player && !pausedLens && !groupBlocked ? engineIssue(choice) : '');
  if (camera.zoom) {
    const mode =
      camera.id === page.fullscreenId
        ? 'fullscreen'
        : !page.fullscreenId && camera.id === page.focusId
          ? 'focus'
          : 'page';
    camera.zoom.setMode(mode);
    camera.review?.setZoomMode(mode);
  }
  const state = off
    ? 'off'
    : error
      ? 'error'
      : live
        ? 'live'
        : groupBlocked || pausedLens
          ? 'idle'
          : player || camera.retryTimer || camera.locating
            ? 'loading'
            : wanted
              ? 'waiting'
              : 'idle';
  const stateLabels = {
    off: 'המצלמה כבויה',
    error: 'החיבור נקטע',
    live: 'בשידור חי',
    loading: 'מתחבר…',
    waiting: 'ממתין להתחברות',
    idle: 'מושהה',
  };
  card.dataset.state = state;
  card.dataset.size = preferences.large.has(camera.layoutId) ? 'large' : 'regular';
  const status = off
    ? stateLabels.off
    : power?.busy
      ? 'בודק מצב הפעלה…'
      : powerPending
        ? 'מצב ההפעלה טרם אומת'
        : camera.locating?.checkingNetwork
          ? 'בודק חיבור רשת…'
          : camera.locating
            ? 'בודק כתובת מצלמה…'
            : isArchived(camera) && wanted
              ? 'מושהה לצפייה בהקלטות'
              : groupBlocked
                ? engineIssue(choice)
                : pausedLens
                  ? 'בחרו בעדשה זו כדי לעבור אליה'
                  : isSuspended(camera) && wanted
                    ? 'מושהה זמנית'
                    : camera.autoplayBlocked
                      ? 'לחצו לנגן כדי להתחיל צפייה'
                      : camera.stalled
                        ? 'ממתין לחידוש הווידאו…'
                        : error || stateLabels[state];
  card.toggleAttribute('data-interrupted', Boolean(camera.autoplayBlocked || camera.stalled || camera.archivePaused));
  card.toggleAttribute('data-wanted', wanted);
  const actualEngine = player ? (camera.native ? 'xiaomi' : 'go2rtc') : choice.engine;
  card.dataset.engine = actualEngine;
  const showPad = page.canControl && camera.features?.move && usesNative(camera);
  const pending = Boolean(camera.catalogPending);
  buttons.edit.disabled = !page.canControl || pending;
  buttons.fullscreen.disabled = pending && !player && page.fullscreenId !== camera.id && page.focusId !== camera.id;
  const retryNative = wantsNative(camera) && camera.nativeFailed;
  const retry =
    !camera.catalogPending && wanted && !groupBlocked && !pausedLens && (error || retryNative)
      ? retryNative
        ? 'נסה שוב את מנוע שיאומי'
        : 'נסה לנגן שוב'
      : undefined;
  const groupOverride = xiaomiGroups.get(camera.features?.group);
  const groupEngine =
    canUseNativeActions(camera) && (groupOverride === camera.id || (groupBlocked && camera.features?.direct))
      ? groupOverride === camera.id
        ? 'חזור ל־go2rtc'
        : 'עבור ל־Xiaomi'
      : undefined;
  const talkAvailable =
    page.canControl &&
    canUseNativeActions(camera) &&
    supportsLiveTalk(camera.features) &&
    camera.features?.talk === true;
  const talkFocus = talkAvailable && camera.features?.talkWideband === true && page.focusId !== camera.id;
  if (buttons.talk.hasAttribute('data-talk-focus') !== talkFocus) {
    buttons.talk.toggleAttribute('data-talk-focus', talkFocus);
    label(buttons.talk, talkFocus ? 'פתח מצלמה לדיבור' : 'פתח דיבור דו־צדדי', name);
  }
  buttons.talk.hidden = !talkAvailable;
  buttons.talk.disabled = !(
    talkAvailable && (talkFocus ? !off && !powerPending : camera.native && live && !camera.sharedNative)
  );
  if (buttons.talk.disabled) camera.talk.stop();
  const hasSound = liveSound(camera, page.talkSoundId);
  camera.playbackView.update({
    name,
    status: camera.catalogPending ? (live ? 'שידור פעיל · הקטלוג לא אומת' : 'ממתין לאימות המצלמה') : status,
    engine:
      camera.catalogPending && !live ? '' : (actualEngine === 'xiaomi' ? 'Xiaomi' : 'go2rtc') + engineNotice(camera),
    playing: camera.catalogPending ? wanted : wanted && !camera.autoplayBlocked && !pausedLens && !groupBlocked,
    playDisabled: off || !!power?.busy || (camera.catalogPending ? !wanted : groupBlocked),
    retry,
    groupEngine,
    sound: !live ? undefined : hasSound ? 'on' : camera.audioBlocked ? 'blocked' : 'off',
    soundDisabled: (camera.catalogPending ? !hasSound : !live) || page.talkSoundId !== undefined,
    movement: showPad ? { ...camera.moveState, disabled: !canMoveCamera(camera) } : undefined,
  });
  label(buttons.size, preferences.large.has(camera.layoutId) ? 'הקטן חלון' : 'הגדל חלון', name);
  icon(buttons.size, preferences.large.has(camera.layoutId) ? 'narrow' : 'widen');
  buttons.size.setAttribute('aria-pressed', String(preferences.large.has(camera.layoutId)));
  updateSizeAvailability(camera);
  buttons.focus.hidden = actualEngine === 'xiaomi' || page.focusId === camera.id;
  buttons.focus.disabled = pending;
  label(buttons.focus, 'פתח מצלמה עם שליטה', name);
  const enlarged = page.fullscreenId === camera.id;
  card.classList.toggle('is-expanded', enlarged);
  label(buttons.fullscreen, enlarged ? 'צא ממסך מלא' : 'מסך מלא', name);
  icon(buttons.fullscreen, enlarged ? 'contract-diagonal' : 'expand-diagonal');
  camera.review?.updateLive();
  updateQuality(camera);
  if (player?.video) {
    player.video.muted = !hasSound;
    player.video.volume = camera.archiveVolume ?? preferences.volume / 100;
  }
  if (camera.catalogPending) {
    card.dataset.state = camera.live ? 'live' : wanted ? 'waiting' : 'idle';
  }
}

/** @param {Camera} camera */
export function updateSizeAvailability(camera) {
  camera.buttons.size.hidden =
    !!shortcut ||
    preferences.columns === '1' ||
    compactCameraGrid.matches ||
    page.focusId === camera.id ||
    page.fullscreenId === camera.id;
}

export function closeTileActions(restoreFocus = false) {
  const camera = page.tileActionsCamera;
  if (!camera) return;
  page.tileActionsCamera = undefined;
  camera.actionPanel.hidden = true;
  camera.buttons.more.setAttribute('aria-expanded', 'false');
  if (restoreFocus) camera.buttons.more.focus({ preventScroll: true });
}

export function updateToolbar() {
  const all = Array.from(devices.values());
  button('start-all').disabled = !all.some(camera => !camera.wanted && engineChoice(camera).available);
  button('stop-all').disabled = !page.cardReview?.engaged && !all.some(camera => camera.wanted);
  button('refresh').disabled = page.refreshing;
  const visible = roomOrder();
  button('reorder').disabled = !camerasOf(visible).some(camera => !camera.catalogPending) || !!page.focusId;
  const index = visible.indexOf(page.focusId ?? '');
  button('focus-previous').disabled = index <= 0;
  button('focus-next').disabled = index < 0 || index >= visible.length - 1;
  const focused = devices.get(page.focusId);
  byId('retry-direct').hidden = !(focused && !focused.catalogPending && wantsNative(focused) && focused.nativeFailed);
}

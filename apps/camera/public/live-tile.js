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
  shownIn,
  usesNative,
  wantsNative,
} from './live-choice.js';
import { roomOrder } from './live-order.js';
import {
  cameraPower,
  camerasOf,
  devices,
  liveQualityPreference,
  liveTab,
  page,
  pageView,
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

/** What was chosen for the quality of the picture, and what plays. @param {Camera} camera */
function qualityView(camera) {
  const { player, attempt } = camera;
  const video = player?.video;
  const wanted = requestedLiveQuality(camera);
  const requested = player ? attempt?.quality : undefined;
  return {
    qualityChoice: liveQualityPreference.valueFor(camera.layoutId),
    quality: {
      dimensions:
        camera.live && video?.videoWidth && video.videoHeight ? `${video.videoWidth}×${video.videoHeight}` : '',
      requested,
      original: camera.features?.originalHighProfile,
      pending: requested !== undefined && requested !== wanted,
      applying: Boolean(attempt?.qualityApplying),
      failed: attempt?.qualityError !== undefined && attempt.qualityError === wanted,
      available: Boolean(
        page.canControl &&
        camera.features?.liveQuality &&
        (player ? camera.native : usesNative(camera)) &&
        !camera.catalogPending &&
        !camera.card.classList.contains('archive-handoff'),
      ),
    },
  };
}

/** @param {Camera} camera */
export function updateQuality(camera) {
  camera.tile.update(qualityView(camera));
}

/** @param {Camera} camera */
export function requestedLiveQuality(camera) {
  if (!camera.features?.liveQuality) return;
  const chosen = liveQualityPreference.valueFor(camera.layoutId);
  if (chosen !== 'auto') return chosen;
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

/** Whether the camera itself is on, as far as it is known. @param {Camera} camera */
function powerState(camera) {
  const power = cameraPower.get(camera.features?.group);
  return {
    off: power?.on === false || (!power && camera.features?.poweredOff === true),
    unknown: power?.on === null || (!power && Boolean(camera.features?.powerPending)),
    busy: Boolean(power?.busy),
  };
}

/** Whether a conversation may open through the camera now. @param {Camera} camera */
export function talkState(camera) {
  const available =
    page.canControl &&
    canUseNativeActions(camera) &&
    supportsLiveTalk(camera.features) &&
    camera.features?.talk === true;
  // A wideband conversation needs the whole camera, so it first opens alone on the page.
  const opensCamera = available && camera.features?.talkWideband === true && page.focusId !== camera.id;
  const { off, unknown } = powerState(camera);
  const ready = opensCamera ? !off && !unknown : camera.native && camera.live && !camera.sharedNative;
  return { available, opensCamera, ready: Boolean(available && ready) };
}

const stateLabels = {
  off: 'המצלמה כבויה',
  error: 'החיבור נקטע',
  live: 'בשידור חי',
  loading: 'מתחבר…',
  waiting: 'ממתין להתחברות',
  idle: 'מושהה',
};

/** What stands between the camera and its picture. @param {Camera} camera */
function playbackFacts(camera) {
  const choice = engineChoice(camera);
  const issue = engineIssue(choice);
  // The other lens of the camera plays now, or this lens cannot play in the engine of its camera.
  const pausedLens = Boolean(alternateLens(camera));
  const blocked = choice.reason === 'groupGo2rtc';
  const held = pausedLens || blocked;
  const error = camera.error || (camera.wanted && !camera.player && !held ? issue : '');
  return { choice, issue, pausedLens, blocked, held, error };
}

/** @typedef {ReturnType<typeof playbackFacts>} Facts */

/** @param {Camera} camera @param {Facts} facts @returns {keyof typeof stateLabels} */
function playbackState(camera, { held, error }) {
  const { live, player, wanted } = camera;
  if (camera.catalogPending) return live ? 'live' : wanted ? 'waiting' : 'idle';
  if (powerState(camera).off) return 'off';
  if (error) return 'error';
  if (live) return 'live';
  if (held) return 'idle';
  if (player || camera.retryTimer || camera.locating) return 'loading';
  return wanted ? 'waiting' : 'idle';
}

/** @param {Camera} camera @param {Facts} facts @param {keyof typeof stateLabels} state */
function playbackStatus(camera, { issue, pausedLens, blocked, error }, state) {
  const { live, wanted, locating } = camera;
  if (camera.catalogPending) return live ? 'שידור פעיל · הקטלוג לא אומת' : 'ממתין לאימות המצלמה';
  const { off, unknown, busy } = powerState(camera);
  if (off) return stateLabels.off;
  if (busy) return 'בודק מצב הפעלה…';
  if (unknown) return 'מצב ההפעלה טרם אומת';
  if (locating) return locating.checkingNetwork ? 'בודק חיבור רשת…' : 'בודק כתובת מצלמה…';
  if (isArchived(camera) && wanted) return 'מושהה לצפייה בהקלטות';
  if (blocked) return issue;
  if (pausedLens) return 'בחרו בעדשה זו כדי לעבור אליה';
  if (isSuspended(camera) && wanted) return 'מושהה זמנית';
  if (camera.autoplayBlocked) return 'לחצו לנגן כדי להתחיל צפייה';
  if (camera.stalled) return 'ממתין לחידוש הווידאו…';
  return error || stateLabels[state];
}

/** What can be done about the engine of the whole camera from this card. @param {Camera} camera @param {Facts} facts */
function engineSwitch(camera, { blocked }) {
  if (!canUseNativeActions(camera)) return;
  if (xiaomiGroups.get(camera.features?.group) === camera.id) return 'חזור ל־go2rtc';
  return blocked && camera.features?.direct ? 'עבור ל־Xiaomi' : undefined;
}

/** What the card shows of the camera now. @param {Camera} camera @returns {Parameters<Camera['tile']['update']>[0]} */
function tileView(camera) {
  const { player, live, wanted, features } = camera;
  const pending = Boolean(camera.catalogPending);
  const facts = playbackFacts(camera);
  const { blocked, held, error, choice } = facts;
  const state = playbackState(camera, facts);
  const power = powerState(camera);
  const talk = talkState(camera);
  const native = player ? Boolean(camera.native) : choice.engine === 'xiaomi';
  const nativeFailed = wantsNative(camera) && camera.nativeFailed;
  const heard = liveSound(camera, page.talkSoundId);
  const alone = page.focusId === camera.id;
  const fullscreen = page.fullscreenId === camera.id;
  const usable = canUseNativeActions(camera);
  return {
    name: camera.name,
    room: camera.room,
    canControl: page.canControl,
    catalogPending: pending,
    state,
    status: playbackStatus(camera, facts, state),
    engine: native ? 'xiaomi' : 'go2rtc',
    engineText: pending && !live ? '' : (native ? 'Xiaomi' : 'go2rtc') + engineNotice(camera),
    wanted,
    interrupted: Boolean(camera.autoplayBlocked || camera.stalled || camera.archivePaused),
    recordings: Boolean(usable && features?.recordings),
    // The fast videos are there for everyone who may see the recordings.
    settings: Boolean(usable && ((page.canControl && features?.settings) || (!shortcut && features?.recordings))),
    large: preferences.large.has(camera.layoutId),
    sizeHidden: sizeHidden(camera),
    fullscreen,
    fullscreenDisabled: pending && !player && !fullscreen && !alone,
    focusHidden: native || alone,
    playing: pending ? wanted : wanted && !camera.autoplayBlocked && !held,
    playDisabled: power.off || power.busy || (pending ? !wanted : blocked),
    retry:
      !pending && wanted && !held && (error || nativeFailed)
        ? nativeFailed
          ? 'נסה שוב את מנוע שיאומי'
          : 'נסה לנגן שוב'
        : undefined,
    groupEngine: engineSwitch(camera, facts),
    sound: !live ? undefined : heard ? 'on' : camera.audioBlocked ? 'blocked' : 'off',
    soundDisabled: (pending ? !heard : !live) || page.talkSoundId !== undefined,
    talkAvailable: talk.available,
    talkDisabled: !talk.ready,
    talkOpensCamera: talk.opensCamera,
    movement:
      page.canControl && features?.move && usesNative(camera)
        ? { ...camera.moveState, disabled: !canMoveCamera(camera) }
        : undefined,
    angles: camera.angleState,
    ...qualityView(camera),
  };
}

/** @param {Camera} camera */
export function updateTile(camera) {
  camera.recording.render();
  // A conversation that lost its picture ends first, and with it what is heard on the page.
  if (!talkState(camera).ready) camera.talk.stop();
  camera.tile.update(tileView(camera));
  const mode = shownIn(camera);
  camera.zoom.setMode(mode);
  camera.review?.setZoomMode(mode);
  camera.review?.updateLive();
  const video = camera.player?.video;
  if (video) {
    video.muted = !liveSound(camera, page.talkSoundId);
    video.volume = camera.archiveVolume ?? preferences.volume / 100;
  }
}

/** Whether a larger card would look the same. @param {Camera} camera */
function sizeHidden(camera) {
  return (
    !!shortcut ||
    preferences.columns === '1' ||
    compactCameraGrid.matches ||
    page.focusId === camera.id ||
    page.fullscreenId === camera.id
  );
}

/** @param {Camera} camera */
export function updateSizeAvailability(camera) {
  camera.tile.update({ sizeHidden: sizeHidden(camera) });
}

export function closeTileActions(restoreFocus = false) {
  const camera = page.tileActionsCamera;
  if (!camera) return;
  page.tileActionsCamera = undefined;
  camera.tile.update({ menuOpen: false });
  if (restoreFocus) camera.tile.button('more').focus({ preventScroll: true });
}

export function updateToolbar() {
  const all = [...devices.values()];
  const visible = roomOrder();
  const index = visible.indexOf(page.focusId ?? '');
  const focused = devices.get(page.focusId);
  pageView.update({
    startDisabled: !all.some(camera => !camera.wanted && engineChoice(camera).available),
    stopDisabled: ![...page.cardReviews].some(review => review.engaged) && !all.some(camera => camera.wanted),
    refreshing: page.refreshing,
    reorderDisabled: !camerasOf(visible).some(camera => !camera.catalogPending) || !!page.focusId,
    previousDisabled: index <= 0,
    nextDisabled: index < 0 || index >= visible.length - 1,
    directRetry: Boolean(focused && !focused.catalogPending && wantsNative(focused) && focused.nativeFailed),
  });
}

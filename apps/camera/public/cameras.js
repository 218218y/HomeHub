import { readJson } from './bounded-json.js';
import { createMsePlayer } from './mse-player.js';
import { startLiveSession } from './live-session.js';
import {
  shouldLocateAfterTransport,
  reserveAddressLookup,
  reserveCatalogConnectionRetry,
  nativeStablePlaybackMs,
  canVerifyRejectedAddress,
  verifiedAddressRetry,
  repairedEnginePeers,
  exclusiveLens,
  groupLocationInProgress,
  liveEngine,
  liveSound,
  nativeBusy,
  recoverNative,
  suspendLive,
} from './live-policy.js';
import { attachZoom } from './video-zoom.js';
import { bindPlaybackActivity } from './playback-controls.js';
import { createLiveQualityPreference, liveQualityKey } from './live-quality-preference.js';
import { cameraMovement, createArchive } from './camera-tools.js';
import { bindCardReview } from './camera-card-review.js';
import { bindFullscreen } from './archive-presentation.js';
import {
  checked,
  decodeControlTicket,
  decodeLocateResult,
  decodePowerState,
  decodePresentation,
} from './camera-http.js';
import {
  cameraLayoutId,
  createInventoryReader,
  decodeInventoryPreview,
  inventoryChanges,
  orderCameraInventory,
} from './camera-inventory.js';
import { claimArchive, watchArchives } from './archive-presence.js';
import { shortcutMode, observeShortcutSize } from './home-shortcuts.js';
import { layoutState } from './browser-state.js';
import {
  layoutKey as storageKey,
  layoutLimit,
  readCameraPreferences,
  encodeCameraPreferences,
} from './layout-preference.js';
import { mount } from './runtime.js';
import { createServiceCheck } from './camera-service-check.js';
import { watchControl } from './camera-role.js';
import { addPlaybackTotals, finishFreeze, finishWatching, playbackMetrics } from './playback-metrics.js';
import { bindLiveTalk, supportsLiveTalk, createTalkCoordinator } from './live-talk.js';
import { bindLiveRecording } from './live-recording.js';
import { bindCameraReorder } from './camera-reorder.js';
import { bindCameraLayout } from './camera-layout.js';
import { cameraDeviceSettings } from './camera-device-settings.js';
import {
  mountLivePlayback,
  mountLiveQuality,
  mountCameraSettings,
  mountCameraEditor,
  mountCameraAccount,
} from './camera-shell.js';

/**
 * @typedef {import('./camera-inventory.js').CameraRow} CameraRow
 * @typedef {'low' | 'high'} Quality
 * @typedef {import('./playback-metrics.js').Attempt & {
 *   quality?: Quality | undefined, qualityUnknown?: boolean, qualityApplying?: boolean, qualityError?: Quality | undefined
 * }} Attempt
 * @typedef {{
 *   video: HTMLVideoElement, ondisconnect: () => void, resume: () => void, remove?: () => void,
 *   metrics?: {mimeType?: unknown}, mediaAfter?: (time: number) => boolean,
 *   readonly recordingSource?: import('./live-recording.js').Live | undefined
 * }} Player
 * @typedef {HTMLElement & Player & {
 *   mode: string, src: string, pcConfig: RTCConfiguration, visibilityCheck: boolean, DISCONNECT_TIMEOUT: number,
 *   play: () => void
 * }} CameraStream The element of go2rtc, used only when the browser has no MediaSource.
 * @typedef {ReturnType<typeof setTimeout>} Timer
 * @typedef {'more' | 'settings' | 'edit' | 'fullscreen' | 'focus' | 'size' | 'talk' | 'record' | 'previous' | 'next'} ButtonName
 */

/**
 * One camera on the page: its card, what the person asked for, and the connection that is open now.
 * @typedef {{
 *   id: string, layoutId: string, sourceName: string, name: string, alias: string, room: string, owner: string,
 *   card: HTMLElement, layer: HTMLElement, timeline: HTMLElement, actionPanel: HTMLElement,
 *   buttons: Record<ButtonName, HTMLButtonElement>, controlsLifetime: AbortController,
 *   wanted: boolean, live: boolean, inView: boolean, soundEnabled: boolean, desiredNative: boolean, retries: number,
 *   moveState: {busy: boolean, status: string}, player: Player | null,
 *   playbackView: ReturnType<typeof mountLivePlayback>, quality: ReturnType<typeof mountLiveQuality>,
 *   talk: ReturnType<typeof bindLiveTalk>, recording: ReturnType<typeof bindLiveRecording>,
 *   fullscreen: ReturnType<typeof bindFullscreen>, zoom: ReturnType<typeof attachZoom>, cancelMove: () => void,
 *   review?: ReturnType<typeof bindCardReview<Camera>>, session?: ReturnType<typeof startLiveSession<Player>> | undefined,
 *   features?: import('./camera-inventory.js').Features | undefined, membership?: CameraRow['membership'],
 *   go2rtcAvailable?: boolean | undefined, go2rtcConfigured?: boolean | undefined, catalogPending?: boolean,
 *   native?: boolean, sharedNative?: boolean, archivePaused?: boolean, stalled?: boolean, autoplayBlocked?: boolean,
 *   audioBlocked?: boolean, displayed?: boolean, mounting?: boolean, focusAutoplay?: boolean, useWebRTC?: boolean,
 *   nativeFailed?: boolean, nativeRetries?: number, recoveryBlocked?: boolean, authAddressBlocked?: boolean,
 *   engineAuthBlocked?: boolean, engineRepairAttempted?: boolean, error?: string | undefined,
 *   networkWarning?: string | undefined, attempt?: Attempt, lastPlayback?: ReturnType<typeof playbackMetrics>,
 *   playbackTotals?: import('./playback-metrics.js').Totals & {engineChanges: number},
 *   preview?: HTMLCanvasElement | undefined, stableTimer?: Timer | undefined, retryTimer?: Timer | undefined,
 *   queuedAt?: number | undefined, liveSince?: number | undefined, archiveVolume?: number | undefined,
 *   locating?: (AbortController & {checkingNetwork?: boolean | undefined}) | undefined,
 *   controlTicket?: string | undefined, controlOpening?: AbortController | undefined,
 *   catalogUnsupportedPlayer?: Player | null, catalogLiveAfter?: number, catalogIdleAfter?: number | undefined,
 *   nextLocateAt?: number | undefined
 * }} Camera
 */

/** @param {string} id */
const byId = id => /** @type {HTMLElement} */ (document.getElementById(id));
/** @param {string} id */
const button = id => /** @type {HTMLButtonElement} */ (document.getElementById(id));
/** @param {string} id */
const dialog = id => /** @type {HTMLDialogElement} */ (document.getElementById(id));
/** @param {string} id */
const templateOf = id => /** @type {HTMLTemplateElement} */ (document.getElementById(id));
/** @type {HTMLMetaElement | null} */
const role = document.querySelector('meta[name="homehub-gateway-role"]');
// A mount is a transport, not a permission. Fail closed for a mounted page
// without a role (including an older gateway). Local access is unchanged.
let canControl = !mount || role?.content === 'control';
if (mount && canControl)
  watchControl(() => {
    canControl = false;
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
const grid = byId('camera-grid');
const template = templateOf('camera-template');
// Looking up no camera, or the group of a camera without one, finds nothing.
/** @type {Map<string | undefined, Camera>} */
const devices = new Map();
/** @type {Map<string | undefined, {on?: boolean | null, busy?: boolean}>} */
const cameraPower = new Map();
const deviceSettings = cameraDeviceSettings(
  dialog('camera-device-settings'),
  mount,
  (/** @type {Camera} */ camera) =>
    Boolean(
      camera &&
      canControl &&
      pageActive &&
      devices.get(camera.id) === camera &&
      canUseNativeActions(camera) &&
      camera.features?.power,
    ),
  toggleCameraPower,
);
/** @type {Map<string | undefined, string>} */
const selectedLenses = new Map();
/** @type {Map<string | undefined, string>} */
const xiaomiGroups = new Map();
const streamTimeout = 22000;
const directStreamTimeout = 25000;
const stalledTimeout = 8000;
const streamStartInterval = 160;
const policies = new Set(['balanced', 'keep', 'economy']);
const engines = new Set(['go2rtc', 'xiaomi']);
const shortcut = shortcutMode();
await layoutState;
const preferences = readCameraPreferences();
/** @type {Storage | undefined} */
let qualityStorage;
try {
  qualityStorage = localStorage;
} catch {
  /* Storage is optional. */
}
const liveQualityPreference = createLiveQualityPreference(qualityStorage);
if (shortcut) {
  document.documentElement.dataset.homeShortcut = 'true';
  const surface = /** @type {HTMLElement} */ (document.querySelector('.cameras-main'));
  let stopSizing = observeShortcutSize(surface);
  window.addEventListener('pagehide', () => stopSizing());
  window.addEventListener('pageshow', event => {
    if (event.persisted) stopSizing = observeShortcutSize(surface);
  });
  Object.assign(preferences, {
    columns: '1',
    order: [],
    large: new Set(),
    roomOrders: {},
    resumeSelection: false,
    selected: new Set(),
    audioByDefault: false,
    policy: 'economy',
  });
}
/** @type {string[]} */
let order = [];
let roomFilter = '';
/** @type {Camera | undefined} */
let tileActionsCamera;
const compactCameraGrid = matchMedia('(max-width: 560px)');
/** @type {string | undefined} */
let focusId;
/** @type {AbortController | undefined} */
let focusRequest;
const liveTab = crypto.randomUUID();
/** @type {string | undefined} */
let talkSoundId;
const talkCoordinator = createTalkCoordinator();
/** @type {unknown} */
let talkProbe;
/** @type {Timer | undefined} */
let talkProbeTimer;
/** @type {'off' | '20' | '40'} */
let talkProbeMode = 'off';
let recordAudio = true;
function discardTalkProbe() {
  clearTimeout(talkProbeTimer);
  talkProbe = undefined;
  settings.update({ talkProbeAvailable: false });
}
/** @param {unknown} probe */
function receiveTalkProbe(probe) {
  if (!pageActive) return;
  discardTalkProbe();
  talkProbe = probe;
  settings.update({ talkProbeAvailable: true });
  talkProbeTimer = setTimeout(discardTalkProbe, 120000);
}
/** @type {string | undefined} */
let fullscreenId;
let editing = false;
let refreshing = false;
const inventoryReader = createInventoryReader(mount, undefined, cameraLayoutId(shortcut) ? shortcut : undefined);
let catalogNeedsRefresh = false;
let inventoryAvailable = false;
/** @type {Timer | undefined} */
let catalogRetry;
let catalogIssue = '';
let pageActive = true;
/** @type {Timer | undefined} */
let queueTimer;
let lastStreamStart = -Infinity;
/** @type {number | undefined} */
let catalogReadyMs;
/** @type {number | undefined} */
let firstLiveFrameMs;
/** @type {{controller: AbortController, camera: Camera, viaLive: boolean} | undefined} */
let catalogueWarmup;
/** @type {Timer | undefined} */
let catalogueWarmupTimer;
let catalogueWakeAt = Infinity;
/**
 * The last request to start all cameras, and how long its pictures took.
 * @type {{
 *   startedAt: number, requested: number, eligible: number, remaining: Set<string>, cancelled: boolean,
 *   alternates: number, firstMs: number | null, allMs: number | null
 * } | undefined}
 */
let allStreams;
/** @type {Promise<void> | undefined} */
let modulePromise;
let moduleAttempt = 0;
/** @type {string | undefined} */
let archiveGroup;
/** @type {string | undefined} */
let archiveLiveId;
/** @type {Camera['review'] | undefined} */
let cardReview;
/** @type {Timer | undefined} */
let hiddenTimer;
let backgroundPaused = false;
/** @type {string[]} */
let catalogOrder = [];
/** @type {Set<string>} */
let otherArchives = new Set();
const archive = createArchive(
  dialog('camera-archive'),
  (/** @type {Camera | undefined} */ camera) => {
    const group = camera?.features?.group;
    if (archiveGroup === group) return;
    archiveGroup = group;
    archiveLiveId = camera?.native && camera.live && !camera.sharedNative ? camera.id : undefined;
    claimArchive(archiveGroup);
    syncCameraSessions();
    if (!group) scheduleCatalogueRefresh(1800);
  },
  camera => {
    if (archiveLiveId !== camera.id) return;
    archiveLiveId = undefined;
    syncCameraSessions();
  },
);
watchArchives(groups => {
  if (groups.size === otherArchives.size && [...groups].every(group => otherArchives.has(group))) return;
  otherArchives = groups;
  syncCameraSessions();
  scheduleCatalogueRefresh(1800);
});

/** The cameras of these ids that are on the page. @param {string[]} ids */
function camerasOf(ids) {
  return ids.flatMap(id => devices.get(id) ?? []);
}

function syncCameraSessions() {
  for (const camera of devices.values()) {
    if (isSuspended(camera) && camera.locating) {
      camera.locating.abort();
      camera.locating = undefined;
    }
    if (isSuspended(camera) && camera.player) {
      if (isArchived(camera)) holdLastFrame(camera);
      clearPlayback(camera, true);
    } else {
      const pauseForArchive = camera.id === archiveLiveId;
      if (camera.native && camera.player && camera.archivePaused !== pauseForArchive) {
        camera.archivePaused = pauseForArchive;
        if (pauseForArchive) camera.player.video.pause();
        else camera.player.resume();
      }
      updateTile(camera);
    }
  }
  reconcile();
}

/** @param {Camera} camera */
function holdLastFrame(camera) {
  const video = camera.player?.video;
  if (!video?.videoWidth || !video.videoHeight) return;
  const frame = document.createElement('canvas');
  frame.width = Math.min(640, video.videoWidth);
  frame.height = Math.round((frame.width * video.videoHeight) / video.videoWidth);
  frame.className = 'ptz-preview';
  frame.setAttribute('aria-hidden', 'true');
  try {
    frame.getContext('2d')?.drawImage(video, 0, 0, frame.width, frame.height);
  } catch {
    return;
  }
  camera.preview?.remove();
  camera.preview = frame;
  camera.layer.after(frame);
}

/** @param {Camera} camera */
function isArchived(camera) {
  const group = camera.features?.group;
  return group !== undefined && (group === archiveGroup || otherArchives.has(group));
}

/** @param {Camera} camera */
function isSuspended(camera) {
  const solo = devices.get(fullscreenId || focusId);
  return suspendLive({
    archiveOwner: camera.id === archiveLiveId,
    archived: isArchived(camera),
    conflictingDevice: Boolean(
      solo && camera !== solo && usesNative(solo) && !usesShared(solo) && samePhysical(camera, solo),
    ),
    // An open conversation keeps its camera while the page is in the background.
    policy: preferences.policy,
    background: backgroundPaused && !camera.talk?.active(),
    reviewing: archiveGroup !== undefined && !cardReview?.claimed,
    otherControl: Boolean(focusId && solo && camera !== solo),
  });
}

/** @param {Camera} camera @param {Camera} other */
function samePhysical(camera, other) {
  return camera.features?.group && camera.features.group === other.features?.group;
}

/** @param {Camera} camera */
function groupPreference(camera) {
  return xiaomiGroups.has(camera.features?.group) ? 'xiaomi' : preferences.engine;
}

/** @param {Camera} camera */
function wantsNative(camera) {
  return groupPreference(camera) === 'xiaomi' || focusId === camera.id;
}

/** @param {Camera} camera */
function exclusiveTalkFocus(camera) {
  const focused = devices.get(focusId);
  return focused?.features?.talkWideband === true && samePhysical(camera, focused);
}

/** @param {Camera} camera */
function engineChoice(camera, control = focusId === camera.id) {
  if (camera.catalogPending)
    return { engine: camera.player ? (camera.native ? 'xiaomi' : 'go2rtc') : preferences.engine, available: false };
  const peers = [...devices.values()].filter(other => other !== camera && samePhysical(camera, other));
  const preference = groupPreference(camera);
  return liveEngine({
    preference,
    control,
    supported: inventoryAvailable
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
function usesShared(camera) {
  return (
    groupPreference(camera) === 'xiaomi' &&
    preferences.dualView &&
    camera.features?.sharedLive === true &&
    !exclusiveTalkFocus(camera)
  );
}

/** @param {Camera} camera */
function usesNative(camera) {
  return engineChoice(camera).engine === 'xiaomi';
}

/** @param {Camera} camera */
function alternateLens(camera) {
  if (!camera.features?.group || !usesNative(camera) || usesShared(camera)) return false;
  const peers = camerasOf(order).filter(other => samePhysical(camera, other) && usesNative(other));
  if (peers.length < 2) return false;
  const selected = exclusiveLens(peers, selectedLenses.get(camera.features.group), fullscreenId || focusId);
  return selected && selected !== camera;
}

/** @param {Camera} camera */
function engineNotice(camera) {
  const shared = engineChoice(camera).reason === 'shared' ? ' · מצלמה מרובת ערוצים' : '';
  return shared + (camera.features?.missingFromAccount ? ' · חסרה ברשימת החשבון' : '');
}

/** @param {ReturnType<typeof engineChoice>} choice */
function engineIssue({ engine, reason, available }) {
  if (available) return '';
  if (reason === 'groupGo2rtc') return 'העדשה אינה מוגדרת ב־go2rtc. אפשר להעביר את המצלמה ל־Xiaomi.';
  if (engine === 'go2rtc') return 'השידור דרך go2rtc אינו זמין כרגע.';
  return reason === 'unsupported'
    ? 'חיבור Xiaomi אינו זמין לערוץ זה. אפשר לבחור go2rtc בהגדרות.'
    : 'פרטי השידור הישיר אינם זמינים כרגע.';
}

function savePreferences() {
  if (shortcut) return;
  try {
    if (preferences.resumeSelection && devices.size) {
      for (const camera of devices.values()) {
        if (camera.wanted && !camera.focusAutoplay && !alternateLens(camera)) preferences.selected.add(camera.layoutId);
        else preferences.selected.delete(camera.layoutId);
      }
    }
    localStorage.setItem(
      storageKey,
      encodeCameraPreferences(
        preferences,
        order.length ? camerasOf(order).map(camera => camera.layoutId) : preferences.order,
      ),
    );
  } catch {
    // Layout remains usable when browser storage is blocked.
  }
}

/** @param {HTMLButtonElement} button @param {string} name */
function icon(button, name) {
  button.querySelector('use')?.setAttribute('href', mount + '/assets/icons.svg#' + name);
}

/** @param {HTMLButtonElement} button @param {string} text */
function label(button, text, name = '') {
  button.title = text;
  button.setAttribute('aria-label', name ? text + ' – ' + name : text);
}

/** @param {Camera} camera */
function updateQuality(camera) {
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
      canControl &&
      camera.features?.liveQuality &&
      (player ? camera.native : usesNative(camera)) &&
      !camera.catalogPending &&
      !camera.card.classList.contains('archive-handoff'),
    ),
  });
}

/** @param {Camera} camera */
function requestedLiveQuality(camera) {
  if (!camera.features?.liveQuality) return;
  if (camera.quality.value !== 'auto') return camera.quality.value;
  const width = camera.layer.clientWidth * Math.min(2, window.devicePixelRatio || 1);
  return width > 0 && width <= 520 && focusId !== camera.id && fullscreenId !== camera.id ? 'low' : 'high';
}

/** @param {Camera} camera */
async function applyLiveQuality(camera, retry = false) {
  const attempt = camera.attempt,
    player = camera.player;
  if (
    !canControl ||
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
function updateTile(camera) {
  camera.recording?.render();
  const { card, buttons, name, wanted, player, live } = camera;
  const power = cameraPower.get(camera.features?.group);
  const off = power?.on === false || (!power && camera.features?.poweredOff === true);
  const powerPending = power?.on === null || (!power && camera.features?.powerPending);
  buttons.settings.hidden = !(canControl && canUseNativeActions(camera) && camera.features?.power);
  const choice = engineChoice(camera);
  const pausedLens = alternateLens(camera);
  const groupBlocked = choice.reason === 'groupGo2rtc';
  const error = camera.error || (wanted && !player && !pausedLens && !groupBlocked ? engineIssue(choice) : '');
  if (camera.zoom) {
    const mode = camera.id === fullscreenId ? 'fullscreen' : !fullscreenId && camera.id === focusId ? 'focus' : 'page';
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
  const showPad = canControl && camera.features?.move && usesNative(camera);
  const pending = Boolean(camera.catalogPending);
  buttons.edit.disabled = !canControl || pending;
  buttons.fullscreen.disabled = pending && !player && fullscreenId !== camera.id && focusId !== camera.id;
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
    canControl && canUseNativeActions(camera) && supportsLiveTalk(camera.features) && camera.features?.talk === true;
  const talkFocus = talkAvailable && camera.features?.talkWideband === true && focusId !== camera.id;
  if (buttons.talk.hasAttribute('data-talk-focus') !== talkFocus) {
    buttons.talk.toggleAttribute('data-talk-focus', talkFocus);
    label(buttons.talk, talkFocus ? 'פתח מצלמה לדיבור' : 'פתח דיבור דו־צדדי', name);
  }
  buttons.talk.hidden = !talkAvailable;
  buttons.talk.disabled = !(
    talkAvailable && (talkFocus ? !off && !powerPending : camera.native && live && !camera.sharedNative)
  );
  if (buttons.talk.disabled) camera.talk.stop();
  const hasSound = liveSound(camera, talkSoundId);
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
    soundDisabled: (camera.catalogPending ? !hasSound : !live) || talkSoundId !== undefined,
    movement: showPad ? { ...camera.moveState, disabled: !canMoveCamera(camera) } : undefined,
  });
  label(buttons.size, preferences.large.has(camera.layoutId) ? 'הקטן חלון' : 'הגדל חלון', name);
  icon(buttons.size, preferences.large.has(camera.layoutId) ? 'narrow' : 'widen');
  buttons.size.setAttribute('aria-pressed', String(preferences.large.has(camera.layoutId)));
  updateSizeAvailability(camera);
  buttons.focus.hidden = actualEngine === 'xiaomi' || focusId === camera.id;
  buttons.focus.disabled = pending;
  label(buttons.focus, 'פתח מצלמה עם שליטה', name);
  const enlarged = fullscreenId === camera.id;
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
function updateSizeAvailability(camera) {
  camera.buttons.size.hidden =
    !!shortcut ||
    preferences.columns === '1' ||
    compactCameraGrid.matches ||
    focusId === camera.id ||
    fullscreenId === camera.id;
}

compactCameraGrid.addEventListener('change', () => {
  for (const camera of devices.values()) updateSizeAvailability(camera);
});

function closeTileActions(restoreFocus = false) {
  const camera = tileActionsCamera;
  if (!camera) return;
  tileActionsCamera = undefined;
  camera.actionPanel.hidden = true;
  camera.buttons.more.setAttribute('aria-expanded', 'false');
  if (restoreFocus) camera.buttons.more.focus({ preventScroll: true });
}

/** @param {Camera} camera */
function canUseNativeActions(camera) {
  return !camera.catalogPending && inventoryAvailable;
}

/** @param {Camera} camera */
function canMoveCamera(camera) {
  return (
    canControl &&
    pageActive &&
    !document.hidden &&
    canUseNativeActions(camera) &&
    camera.features?.move &&
    camera.native &&
    camera.live &&
    !camera.archivePaused &&
    !camera.card.classList.contains('archive-handoff')
  );
}

function updateToolbar() {
  const all = Array.from(devices.values());
  button('start-all').disabled = !all.some(camera => !camera.wanted && engineChoice(camera).available);
  button('stop-all').disabled = !cardReview?.engaged && !all.some(camera => camera.wanted);
  button('refresh').disabled = refreshing;
  const visible = roomOrder();
  button('reorder').disabled = !camerasOf(visible).some(camera => !camera.catalogPending) || !!focusId;
  const index = visible.indexOf(focusId ?? '');
  button('focus-previous').disabled = index <= 0;
  button('focus-next').disabled = index < 0 || index >= visible.length - 1;
  const focused = devices.get(focusId);
  byId('retry-direct').hidden = !(focused && !focused.catalogPending && wantsNative(focused) && focused.nativeFailed);
}

/** @param {Camera} camera */
function isPlaybackContextActive(camera) {
  const soloId = fullscreenId || focusId;
  return !document.hidden && (soloId ? soloId === camera.id : matchesRoom(camera));
}

/** @param {Camera} camera */
function isDisplayed(camera) {
  return isPlaybackContextActive(camera) && (fullscreenId === camera.id || focusId === camera.id || camera.inView);
}

/** @param {Camera} camera */
function canStartPlayback(camera) {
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
    pageActive &&
    isPlaybackContextActive(camera) &&
    engineChoice(camera).available
  );
}

// Native confirm() is suppressed in a cross-origin sandboxed frame. Use the
// same accessible in-page confirmation locally and through the gateway.
/** @type {Promise<boolean> | undefined} */
let powerConfirmation;
/** @param {string} message */
function confirmCameraPower(message) {
  const confirmation = dialog('camera-power-confirm');
  if (powerConfirmation || confirmation.open || !pageActive) return Promise.resolve(false);
  confirmation.returnValue = '';
  byId('camera-power-message').textContent = message;
  confirmation.showModal();
  /** @type {HTMLElement} */ (confirmation.querySelector('[value="cancel"]')).focus();
  powerConfirmation = new Promise(resolve => {
    confirmation.addEventListener(
      'close',
      () => {
        powerConfirmation = undefined;
        resolve(pageActive && confirmation.returnValue === 'confirm');
      },
      { once: true },
    );
  });
  return powerConfirmation;
}

/** @param {Camera} camera @param {boolean} desired @param {boolean} expected */
async function toggleCameraPower(camera, desired, expected) {
  const group = camera.features?.group;
  if (!canControl || !group || !canUseNativeActions(camera) || !camera.features?.power || cameraPower.get(group)?.busy)
    return;
  const peers = () => [...devices.values()].filter(item => item.features?.group === group);
  const paint = () => {
    for (const item of peers()) updateTile(item);
  };
  const state = cameraPower.get(group) ?? {};
  const endpoint = mount + '/api/devices/' + camera.id + '/power';
  /** @param {number} timeout @param {RequestInit} [options] */
  const power = async (timeout, options = {}) => {
    const signal = AbortSignal.timeout(timeout);
    const response = await checked(fetch(endpoint, { ...options, signal }));
    return decodePowerState(await readJson(response, signal, 64 * 1024));
  };
  const read = () => power(22000);
  /** @param {boolean} on @param {boolean} expected */
  const ask = (on, expected) =>
    power(26000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'power' },
      body: JSON.stringify({ on, expected }),
    });
  state.busy = true;
  cameraPower.set(group, state);
  paint();
  let changing = false;
  try {
    const observed = await read();
    state.on = observed.on;
    // The switch describes an explicitly observed state. A stale switch must
    // not invert a change made on another computer while the dialog was open.
    if (observed.on !== expected) {
      reportCatalogIssue('מצב המצלמה השתנה. ההגדרות מתעדכנות.');
      return;
    }
    const on = desired;
    if (on === observed.on) return;
    const name = camera.name;
    const prompt = on ? 'להפעיל את ' + name + '?' : 'לכבות את ' + name + '? הכיבוי יפסיק את השידור מהמצלמה.';
    if (
      !(await confirmCameraPower(prompt)) ||
      !canControl ||
      !pageActive ||
      devices.get(camera.id) !== camera ||
      !canUseNativeActions(camera)
    )
      return;
    changing = true;
    if (!on) {
      if (cardReview?.camera.features?.group === group) closeCardReview();
      for (const item of peers()) {
        archive.closeCamera(item);
        await item.recording.stop();
        setWanted(item, false);
      }
      reconcile();
    }
    try {
      state.on = (await ask(on, observed.on)).on;
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'cameraInUse') throw error;
      await new Promise(resolve => setTimeout(resolve, 850));
      state.on = (await ask(on, observed.on)).on;
    }
  } catch (error) {
    if (changing) {
      try {
        state.on = (await read()).on;
      } catch {
        state.on = null;
      }
    }
    reportCatalogIssue(/** @type {Error} */ (error).message);
  } finally {
    state.busy = false;
    paint();
    reconcile();
  }
}

/** @param {Camera} camera */
function updatePlaybackTimer(camera) {
  const session = camera.session;
  if (!session) return;
  if (camera.live || camera.archivePaused || camera.autoplayBlocked || !isDisplayed(camera)) session.setDeadline();
  else if (camera.stalled) session.setDeadline(stalledTimeout, 'playbackStalled');
  else session.setDeadline(camera.native ? directStreamTimeout : streamTimeout, 'initialFrameTimeout');
}

/** @param {Camera} camera */
function clearPlayback(camera, preservePreview = false) {
  void camera.recording?.stop();
  camera.cancelMove();
  if (camera.live) {
    if (!camera.wanted && camera.features?.catalogWarmup) scheduleCatalogueRefresh(3500);
  }
  camera.liveSince = undefined;
  camera.talk.stop();
  const player = camera.player;
  if (player && camera.attempt) {
    camera.lastPlayback = playbackMetrics(camera);
    if (camera.playbackTotals) addPlaybackTotals(camera.playbackTotals, camera.lastPlayback);
  }
  camera.player = null;
  camera.native = false;
  camera.sharedNative = false;
  camera.archivePaused = false;
  camera.live = false;
  camera.stalled = false;
  camera.autoplayBlocked = false;
  camera.audioBlocked = false;
  const session = camera.session;
  camera.session = undefined;
  clearTimeout(camera.stableTimer);
  camera.stableTimer = undefined;
  if (!preservePreview) {
    camera.preview?.remove();
    camera.preview = undefined;
  }
  session?.dispose();
  if (player) camera.talk.playerClosed(player);
  updateTile(camera);
}

/** @param {Camera} camera @param {number} delay */
function retryAfter(camera, delay) {
  clearTimeout(camera.retryTimer);
  camera.retryTimer = setTimeout(() => {
    camera.retryTimer = undefined;
    reconcile();
  }, delay);
}

const disconnected = 'השידור נותק. המערכת תנסה להתחבר שוב.';
const transportError = 'מנוע השידור לא קיבל תשובה מהמצלמה. המערכת תנסה להתחבר שוב.';
const publicNetwork = 'Windows מסווג את רשת המצלמה כציבורית. ברשת ביתית מוכרת, שנה את פרופיל הרשת לפרטי.';
const missingFirewallRule =
  'חסר כלל חומת אש למנוע go2rtc של HomeHub. במחשב שמריץ את המנוע, הפעילו Manage.cmd camera-network ואשרו ב־Windows.';
/** @type {Partial<Record<string, string>>} */
const nativeFailureMessages = {
  addressConflict:
    'מכשיר אחר ברשת משתמש בכתובת של המצלמה ומפריע לחיבור. קבעו בנתב כתובת קבועה ושונה לכל אחד מהם. המערכת תנסה להתחבר שוב.',
  deviceAuthentication: 'המצלמה דחתה את אימות החיבור הישיר. בדקו את חשבון Xiaomi וכתובת המצלמה.',
  deviceAuthResponse: 'התקבלה תשובת אימות לא תקינה מהמצלמה. אפשר לנסות להתחבר שוב.',
  livePeerClosed: 'המצלמה הודיעה על סיום החיבור. המערכת תנסה להתחבר שוב.',
  liveReadTimeout: 'פג זמן ההמתנה לנתונים מהמצלמה. המערכת תנסה להתחבר שוב.',
  liveReadEOF: 'חיבור המדיה נסגר. המערכת תנסה להתחבר שוב.',
  liveReadFailed: 'קריאת המדיה נכשלה. המערכת תנסה להתחבר שוב.',
  profileSignIn: 'לא התקבל אישור מחשבון Xiaomi לחיבור הישיר.',
  profileUnavailable: 'פרטי החיבור הישיר לחשבון Xiaomi אינם זמינים.',
  timedOut: 'החיבור הישיר לא הושלם בזמן.',
  initialFrameTimeout: 'החיבור הישיר נפתח, אך טרם התקבל פריים.',
  unverifiedBuild: 'אימות מנוע Xiaomi נכשל. אפשר לבדוק את ההתקנה בבדיקת השירותים.',
  engineUnavailable: 'אי אפשר לאמת ששידור go2rtc השתחרר. רעננו את המצלמות ונסו שוב.',
};

/** @param {Camera} camera */
function waitForCamera(camera, message = disconnected) {
  camera.error = message;
  retryAfter(camera, Math.min(60000, 15000 * 2 ** Math.min(2, Math.max(0, camera.retries - 3))));
}

/** @param {Camera} camera @param {Player | null} player @param {string} [failure] */
function recoverPlayback(camera, player, failure) {
  failure ??= 'playbackError';
  if (!camera.wanted || camera.player !== player) return;
  if (camera.attempt) camera.attempt.reason = failure;
  if (camera.catalogPending || isArchived(camera)) {
    clearPlayback(camera, true);
    return;
  }
  const checkNetwork = failure === 'transport';
  const authRejected = failure === 'deviceAuthentication';
  const canVerifyAddress =
    authRejected &&
    !mount &&
    camera.features?.locate &&
    canStartPlayback(camera) &&
    canVerifyRejectedAddress(camera, [...devices.values()], Date.now());
  const canLocate =
    !mount &&
    canStartPlayback(camera) &&
    shouldLocateAfterTransport(camera, [...devices.values()], Date.now(), failure, camera.attempt?.firstFrameMs);
  if (camera.native) {
    const retries = camera.nativeRetries ?? 0;
    const action = recoverNative(failure, retries);
    clearPlayback(camera, true);
    camera.authAddressBlocked = authRejected;
    const message = nativeFailureMessages[failure];
    if (action === 'retry') {
      camera.nativeRetries = retries + 1;
      if (canLocate && camera.features?.locate) void locateCamera(camera, { checkNetwork: true, direct: true });
      else {
        if (message) camera.error = message;
        retryAfter(camera, nativeBusy(failure) ? 2000 : 750 * 2 ** retries + Math.floor(Math.random() * 250));
      }
    } else if (action === 'backoff') {
      camera.nativeRetries = Math.min(7, retries + 1);
      camera.error = nativeBusy(failure) ? 'ממתין לשחרור המצלמה. המערכת תנסה שוב.' : (message ?? disconnected);
      retryAfter(camera, Math.min(60000, 1500 * 2 ** camera.nativeRetries) + Math.floor(Math.random() * 1000));
    } else {
      camera.nativeFailed = true;
      camera.recoveryBlocked = true;
      camera.error = nativeBusy(failure)
        ? 'המצלמה בשימוש בחיבור אחר. אפשר לנסות שוב לאחר שחרור החיבור.'
        : (message ?? 'החיבור הישיר נכשל. אפשר לנסות שוב.');
      if (canVerifyAddress) void locateCamera(camera, { authRejected: true });
    }
    updateTile(camera);
    reconcile();
    return;
  }
  if (failure === 'engineAuthorization') {
    clearPlayback(camera, true);
    camera.engineAuthBlocked = true;
    camera.recoveryBlocked = true;
    camera.error = 'go2rtc דורש אימות חשבון Xiaomi. אפשר לבחור Xiaomi בהגדרות.';
    if (
      !mount &&
      !camera.engineRepairAttempted &&
      camera.features?.locate &&
      canVerifyRejectedAddress(camera, [...devices.values()], Date.now())
    ) {
      camera.engineRepairAttempted = true;
      void locateCamera(camera, { engineRepair: true });
    }
    updateTile(camera);
    reconcile();
    return;
  }
  if (!mount && failure === 'format' && !camera.useWebRTC && window.RTCPeerConnection) {
    camera.useWebRTC = true;
    clearPlayback(camera, true);
    retryAfter(camera, 500);
    return;
  }
  const delay = [750, 2000][camera.retries++];
  if (delay) retryAfter(camera, delay);
  else if (canLocate) {
    clearPlayback(camera, true);
    void locateCamera(camera, { checkNetwork });
    return;
  } else
    waitForCamera(
      camera,
      checkNetwork
        ? camera.networkWarning || transportError
        : failure === 'mediaBuffer'
          ? 'הנגן לא הצליח להמשיך לעבד את הווידאו. הצפייה תחודש אוטומטית.'
          : undefined,
    );
  clearPlayback(camera, true);
  reconcile();
}

/**
 * @param {Camera} camera
 * @param {{checkNetwork?: boolean, direct?: boolean, authRejected?: boolean, engineRepair?: boolean}} options
 */
async function locateCamera(camera, { checkNetwork, direct, authRejected, engineRepair }) {
  /** @type {NonNullable<Camera['locating']>} */
  const controller = new AbortController();
  camera.locating = controller;
  reserveAddressLookup(camera, [...devices.values()], Date.now() + 120000);
  controller.checkingNetwork = checkNetwork;
  updateTile(camera);
  /** @type {string | undefined} */
  let settingsError;
  let message = checkNetwork ? transportError : disconnected;
  let changed = false;
  let addressChanged = false;
  try {
    if (checkNetwork) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]);
      const issue = await fetch(mount + '/api/cameras/' + camera.id + '/live-network', {
        signal,
      })
        .then(response => (response.ok ? readJson(response, signal, 64 * 1024) : null))
        .then(
          report => /** @type {{issue?: unknown} | null} */ (report)?.issue,
          () => undefined,
        );
      if (controller.signal.aborted) return;
      camera.networkWarning =
        issue === 'publicCameraNetwork'
          ? publicNetwork
          : issue === 'missingCameraFirewallRule' && !direct
            ? missingFirewallRule
            : undefined;
      if (camera.networkWarning) message = camera.networkWarning;
      if (issue === 'publicCameraNetwork') {
        // Keep the shared discovery cooldown even if the network check failed.
        return;
      }
      if (!camera.features?.locate) return;
      controller.checkingNetwork = false;
      updateTile(camera);
    }
    const path = mount + '/api/devices/' + camera.id + '/locate' + (engineRepair ? '?repair=engine' : '');
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]);
    const response = await checked(
      fetch(path, {
        method: 'POST',
        headers: { 'X-Camera-Action': 'locate' },
        signal,
      }),
    );
    const result = decodeLocateResult(await readJson(response, signal, 64 * 1024));
    ({ changed, addressChanged } = result);
    if (result.retryInMs !== undefined) {
      reserveAddressLookup(camera, [...devices.values()], Date.now() + result.retryInMs);
    }
  } catch (failure) {
    const { code, message } = /** @type {Error & {code?: string}} */ (failure);
    if (['profileSignIn', 'addressSettingsInvalid', 'addressSettingsUnreadable'].includes(code ?? ''))
      settingsError = message;
  } finally {
    if (camera.locating === controller) {
      camera.locating = undefined;
      if (authRejected) {
        // Only an actual, verified address change can reopen a rejected
        // camera. A failed/unchanged lookup keeps both lenses fenced.
        for (const item of verifiedAddressRetry(camera, [...devices.values()], addressChanged)) {
          item.authAddressBlocked = false;
          item.recoveryBlocked = false;
          item.nativeFailed = false;
          item.nativeRetries = 0;
          item.retries = 0;
          item.error = undefined;
          item.networkWarning = undefined;
          updateTile(item);
        }
        if (settingsError) camera.error = settingsError;
      } else if (engineRepair) {
        if (changed) {
          for (const item of repairedEnginePeers(camera, [...devices.values()])) {
            item.engineAuthBlocked = false;
            item.engineRepairAttempted = true;
            item.recoveryBlocked = false;
            item.error = undefined;
            updateTile(item);
          }
        } else if (settingsError) camera.error = settingsError;
      } else if (changed) {
        camera.retries = 0;
        camera.nativeFailed = false;
        camera.useWebRTC = false;
      } else if (settingsError) {
        camera.recoveryBlocked = true;
        camera.error = settingsError;
      } else waitForCamera(camera, message);
      updateTile(camera);
      reconcile();
    }
  }
}

function loadPlayer() {
  if (!modulePromise) {
    modulePromise = import('/engine/video-rtc.js?load=' + moduleAttempt)
      .then(({ VideoRTC }) => {
        customElements.define('camera-stream', VideoRTC);
      })
      .catch(error => {
        moduleAttempt++;
        modulePromise = undefined;
        throw error;
      });
  }
  return modulePromise;
}

/** @param {Camera} camera */
function handoffRequired(camera) {
  return canUseNativeActions(camera) && camera.features?.move && engineChoice(camera, false).engine === 'go2rtc';
}

/** @param {Camera} camera @param {AbortSignal} signal @param {string} [release] */
async function controlTicket(camera, signal, release) {
  const response = await checked(
    fetch(mount + '/api/devices/' + camera.id + '/control', {
      method: 'POST',
      headers: { 'X-Camera-Action': 'control', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tab: liveTab, owner: camera.owner, ...(release && { release }) }),
      signal,
      keepalive: Boolean(release),
    }),
  );
  // A release only needs to have been accepted; there is no new ticket to use.
  if (release) return void (await response.body?.cancel());
  return decodeControlTicket(await readJson(response, signal, 64 * 1024));
}

/** @param {Camera | undefined} camera */
async function releaseControl(camera, ticket = camera?.controlTicket, confirm = false) {
  if (!camera || !ticket) return;
  try {
    await controlTicket(camera, AbortSignal.timeout(2500), ticket);
    if (camera.controlTicket === ticket) camera.controlTicket = undefined;
  } catch (error) {
    if (confirm) throw error;
    if (camera.controlTicket === ticket) camera.controlTicket = undefined;
  }
}

/** @param {string | undefined} id */
async function requestFocus(id) {
  focusRequest?.abort();
  const camera = devices.get(id);
  if (camera?.catalogPending) return;
  if (!camera || !handoffRequired(camera) || (camera.native && camera.live)) {
    setFocus(id);
    return;
  }
  const controller = new AbortController();
  focusRequest = controller;
  try {
    const ticket = await controlTicket(camera, AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]));
    if (controller.signal.aborted || !pageActive || devices.get(id) !== camera || !canUseNativeActions(camera)) {
      void releaseControl(camera, ticket);
      return;
    }
    camera.controlTicket = ticket;
    setFocus(id);
  } catch {
    if (!controller.signal.aborted) {
      camera.error = 'המצלמה בשימוש או שלא התקבלה הרשאה לשליטה. אפשר לנסות שוב לאחר השחרור.';
      updateTile(camera);
    }
  } finally {
    if (focusRequest === controller) focusRequest = undefined;
  }
}

/** @param {Camera} camera */
async function mountPlayback(camera) {
  const queuedAt = camera.queuedAt;
  camera.mounting = true;
  try {
    const native = usesNative(camera);
    const dual = native && usesShared(camera);
    const Mse = (native || mount || !camera.useWebRTC) && (window.ManagedMediaSource || window.MediaSource);
    if (mount && !Mse) {
      camera.wanted = false;
      camera.error = 'הדפדפן אינו תומך בנגן הווידאו דרך הרשת.';
      updateTile(camera);
      return;
    }
    if (!Mse) await loadPlayer();
    if (devices.get(camera.id) !== camera || !canStartPlayback(camera) || native !== usesNative(camera)) return;
    let ticket = camera.controlTicket;
    if (native && focusId === camera.id && handoffRequired(camera) && !ticket) {
      const controller = new AbortController();
      camera.controlOpening = controller;
      try {
        ticket = await controlTicket(camera, AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]));
      } catch {
        if (!controller.signal.aborted && camera.wanted && focusId === camera.id) {
          camera.error = 'ממתין לשחרור החיבור לצורך שליטה.';
          retryAfter(camera, 3000);
          updateTile(camera);
        }
        return;
      } finally {
        camera.controlOpening = undefined;
      }
    }
    if (
      devices.get(camera.id) !== camera ||
      !canStartPlayback(camera) ||
      native !== usesNative(camera) ||
      dual !== (native && usesShared(camera))
    ) {
      void releaseControl(camera, ticket);
      return;
    }
    camera.controlTicket = undefined;
    const startedAt = performance.now();
    const path = native ? 'xiaomi-mse' : Mse ? 'go2rtc-mse' : 'go2rtc-webrtc';
    const previous = camera.attempt;
    const totals = (camera.playbackTotals ??= {
      watchMs: 0,
      freezeMs: 0,
      freezeCount: 0,
      peakPendingBytes: 0,
      engineChanges: 0,
      failures: {},
    });
    if (previous && previous.path.startsWith('xiaomi') !== native) totals.engineChanges++;
    /** @type {Attempt} */
    const attempt = {
      path,
      queueMs: queuedAt === undefined ? null : Math.round(startedAt - queuedAt),
      attempts: (previous?.attempts ?? 0) + 1,
      firstFrameMs: null,
      freezeCount: 0,
      freezeMs: 0,
      stalledSince: null,
      watchMs: 0,
      playingSince: null,
      stalledMedia: null,
      reason: null,
    };
    camera.attempt = attempt;
    const quality = native ? requestedLiveQuality(camera) : undefined;
    attempt.quality = quality;
    const url =
      mount +
      '/stream?id=' +
      camera.id +
      '&tab=' +
      liveTab +
      (native
        ? '&engine=xiaomi&view=' +
          camera.owner +
          (ticket ? '&control=' + ticket : '') +
          (dual ? '&dual=1' : '') +
          (quality ? '&quality=' + quality : '')
        : canControl && Mse && camera.features?.go2rtcRecording
          ? '&view=' + camera.owner
          : '');
    camera.native = native;
    camera.sharedNative = dual;
    camera.desiredNative = native;
    /** @param {number} lastFrame */
    const whenStalled = lastFrame => {
      if (camera.player !== player || !camera.live) return;
      attempt.freezeCount++;
      attempt.stalledSince = lastFrame;
      attempt.stalledMedia = player.mediaAfter?.(lastFrame) ?? null;
      finishWatching(attempt, lastFrame);
      clearTimeout(camera.stableTimer);
      camera.stableTimer = undefined;
      camera.live = false;
      camera.stalled = true;
      updatePlaybackTimer(camera);
      updateTile(camera);
      updateToolbar();
    };
    const whenPlaying = () => {
      if (camera.player !== player) return;
      const now = performance.now();
      attempt.firstFrameMs ??= Math.round(now - startedAt);
      attempt.playingSince ??= now;
      firstLiveFrameMs ??= Math.round(now);
      if (!allStreams?.cancelled && allStreams?.remaining.delete(camera.id)) {
        const elapsed = Math.round(now - allStreams.startedAt);
        allStreams.firstMs ??= elapsed;
        if (!allStreams.remaining.size) allStreams.allMs = elapsed;
      }
      finishFreeze(attempt, now);
      camera.preview?.remove();
      camera.preview = undefined;
      camera.stalled = false;
      camera.autoplayBlocked = false;
      if (!camera.stableTimer && (camera.retries || camera.nativeRetries)) {
        camera.stableTimer = setTimeout(
          () => {
            camera.stableTimer = undefined;
            camera.retries = 0;
            camera.nativeRetries = 0;
          },
          camera.native ? nativeStablePlaybackMs : 8000,
        );
      }
      if (camera.live) return;
      camera.live = true;
      void applyLiveQuality(camera);
      camera.liveSince = now;
      if (camera.features?.catalogLiveTrial && camera.native && !camera.sharedNative) scheduleCatalogueRefresh(1800);
      if (camera.native) camera.talk.playing(player);
      camera.error = undefined;
      camera.networkWarning = undefined;
      updatePlaybackTimer(camera);
      updateTile(camera);
      updateToolbar();
    };
    /** @type {ReturnType<typeof startLiveSession<Player>>} */
    const session = startLiveSession({
      open(visible, recover) {
        if (Mse)
          return createMsePlayer(Mse, camera.layer, url, visible, recover, native, liveSound(camera, talkSoundId));
        const element = /** @type {CameraStream} */ (document.createElement('camera-stream'));
        element.mode = 'webrtc';
        element.pcConfig.iceServers = [];
        element.visibilityCheck = false;
        element.DISCONNECT_TIMEOUT = 0;
        element.resume = () => {
          if (element.video.paused) element.play();
        };
        camera.layer.append(element);
        try {
          element.video.controls = false;
          element.video.muted = !liveSound(camera, talkSoundId);
          element.src = url;
          return element;
        } catch (error) {
          try {
            element.ondisconnect();
          } finally {
            element.remove();
          }
          throw error;
        }
      },
      visible: () => isDisplayed(camera),
      frameVisible: () => camera.player === player && !camera.archivePaused && isDisplayed(camera),
      playing: whenPlaying,
      stalled: whenStalled,
      failed: failure => recoverPlayback(camera, player, failure),
      resized: () => updateQuality(camera),
      autoMuted() {
        if (!liveSound(camera, talkSoundId)) return;
        camera.audioBlocked = true;
        if (talkSoundId === camera.id) camera.talk.stop('הדפדפן חסם את שמע המצלמה');
        updateTile(camera);
      },
      blocked() {
        camera.autoplayBlocked = true;
        updatePlaybackTimer(camera);
        updateTile(camera);
      },
    });
    /** @type {Player} */
    const player = session.player;
    camera.player = player;
    camera.session = session;
    player.video.setAttribute('aria-label', camera.name);
    updateTile(camera);
  } catch {
    if (canStartPlayback(camera)) recoverPlayback(camera, camera.player);
  } finally {
    camera.mounting = false;
    reconcile();
  }
}

function reconcile() {
  let queued = false;
  for (const camera of devices.values()) {
    if (camera.player && (!camera.wanted || !pageActive || (!camera.catalogPending && alternateLens(camera)))) {
      clearPlayback(camera);
      updateTile(camera);
    } else {
      const displayed = isDisplayed(camera) && !camera.archivePaused;
      if (!displayed) {
        finishFreeze(camera.attempt);
        finishWatching(camera.attempt);
      } else if (!camera.displayed) {
        if (camera.stalled && camera.attempt) camera.attempt.stalledSince = performance.now();
        if (camera.live) {
          // The next presented frame still has to confirm the picture, but an open
          // conversation is not closed because the page was out of view meanwhile.
          if (!camera.talk?.active()) camera.live = false;
          camera.session?.verifyFrame();
          updateTile(camera);
        }
        camera.player?.resume?.();
      }
      camera.displayed = displayed;
      updatePlaybackTimer(camera);
    }
    if (!camera.player && !camera.mounting && canStartPlayback(camera)) {
      camera.queuedAt ??= performance.now();
      queued = true;
    } else camera.queuedAt = undefined;
  }
  updateToolbar();
  if (queueTimer || !queued) return;

  queueTimer = setTimeout(
    () => {
      queueTimer = undefined;
      const eligible = camerasOf(order).filter(item => canStartPlayback(item) && !item.player && !item.mounting);
      const camera = eligible.find(isDisplayed) ?? eligible[0];
      if (camera) {
        lastStreamStart = performance.now();
        void mountPlayback(camera);
      }
      reconcile();
    },
    Math.max(0, streamStartInterval - (performance.now() - lastStreamStart)),
  );
}

/** @param {Camera} camera @param {boolean} wanted */
function setWanted(camera, wanted, retry = false) {
  if (wanted && camera.catalogPending) return;
  if (
    wanted &&
    catalogueWarmup &&
    !catalogueWarmup.viaLive &&
    (catalogueWarmup.camera === camera || samePhysical(catalogueWarmup.camera, camera))
  )
    catalogueWarmup.controller.abort();
  if (!wanted && allStreams?.remaining.has(camera.id)) allStreams.cancelled = true;
  if (!wanted) {
    camera.controlOpening?.abort();
    void releaseControl(camera);
  }
  if (wanted !== camera.wanted || retry) {
    camera.locating?.abort();
    camera.locating = undefined;
    clearTimeout(camera.retryTimer);
    camera.retryTimer = undefined;
    camera.retries = 0;
    camera.nativeRetries = 0;
    camera.nativeFailed = false;
    camera.authAddressBlocked = false;
    camera.engineAuthBlocked = false;
    camera.engineRepairAttempted = false;
    camera.useWebRTC = false;
    camera.recoveryBlocked = false;
    camera.networkWarning = undefined;
    camera.error = undefined;
    if (!wanted) {
      camera.desiredNative = usesNative(camera);
      camera.soundEnabled = preferences.audioByDefault;
      camera.preview?.remove();
      camera.preview = undefined;
    }
  }
  if (wanted && !camera.wanted) camera.soundEnabled = preferences.audioByDefault;
  camera.wanted = wanted;
  updateTile(camera);
}

/** @param {string | undefined} id */
function setFocus(id) {
  const target = devices.get(id);
  if (target?.catalogPending) return;
  reorder.cancel();
  const previous = focusId;
  const leaving = devices.get(previous);
  if (previous !== id) {
    closeTileActions();
    void releaseControl(leaving);
    leaving?.controlOpening?.abort();
  }
  if (previous !== id && leaving?.focusAutoplay) {
    leaving.focusAutoplay = false;
    setWanted(leaving, false);
  }
  focusId = id;
  if (leaving) updateSizeAvailability(leaving);
  if (target) {
    updateSizeAvailability(target);
    if (!target.wanted) target.focusAutoplay = true;
    setWanted(target, true, previous !== id && Boolean(target.nativeFailed || target.recoveryBlocked));
  }
  byId('focus-bar').hidden = !id;
  byId('reorder-hint').hidden = !editing || !!id;
  grid.classList.toggle('is-focused', !!id);
  paintOrder();
  syncCardReviewFullscreen();
  syncPresentation();
  if (id) {
    byId('leave-focus').focus({ preventScroll: true });
    grid.scrollIntoView({ block: 'nearest' });
  } else if (leaving) {
    const { focus, fullscreen } = leaving.buttons;
    (focus.hidden ? fullscreen : focus).focus({ preventScroll: true });
  }
}

function syncPresentation() {
  for (const camera of devices.values()) {
    if (camera.catalogPending) continue;
    const choice = engineChoice(camera);
    const desired = choice.engine === 'xiaomi';
    if (camera.desiredNative !== desired) {
      camera.desiredNative = desired;
      camera.locating?.abort();
      camera.locating = undefined;
      clearTimeout(camera.retryTimer);
      camera.retryTimer = undefined;
      camera.recoveryBlocked = false;
      camera.authAddressBlocked = false;
      camera.engineAuthBlocked = false;
      camera.engineRepairAttempted = false;
      camera.retries = 0;
      camera.nativeRetries = 0;
      camera.error = undefined;
    }
    if (
      !camera.player ||
      (choice.reason !== 'groupGo2rtc' &&
        camera.native === desired &&
        camera.sharedNative === (desired && usesShared(camera)))
    )
      continue;
    if (camera.wanted) holdLastFrame(camera);
    clearPlayback(camera, true);
  }
  syncCameraSessions();
}

function closeCardReview() {
  const review = cardReview;
  if (!review) return;
  cardReview = undefined;
  review.close();
}

/** @param {Camera} camera @param {boolean} fullscreen */
function openCardReview(camera, fullscreen, { passive = false } = {}) {
  if (!pageActive || !camera?.features?.recordings || !canUseNativeActions(camera) || archive.active) return;
  if (cardReview?.camera !== camera) {
    if (passive && cardReview?.engaged) return;
    closeCardReview();
    cardReview = camera.review ??= bindCardReview(camera, cardReviewHost);
    cardReview.open(fullscreen);
  } else cardReview.setFullscreen(fullscreen);
  return cardReview;
}

function syncCardReviewFullscreen() {
  const camera = devices.get(fullscreenId);
  if (!camera || !openCardReview(camera, true, { passive: true })) cardReview?.setFullscreen(false);
}

/** @type {Parameters<typeof bindCardReview<Camera>>[1]} */
const cardReviewHost = {
  get template() {
    return templateOf('camera-archive-template');
  },
  zoomMode: camera =>
    camera.id === fullscreenId ? 'fullscreen' : !fullscreenId && camera.id === focusId ? 'focus' : 'page',
  siblings: camera => [...devices.values()].filter(item => samePhysical(camera, item)),
  cancelFocusRequest: () => focusRequest?.abort(),
  releaseControl: camera => releaseControl(camera, camera.controlTicket, true),
  defaultVolume: () => preferences.volume / 100,
  warmingUp: camera => catalogueWarmup?.camera === camera,
  phaseChanged: updateToolbar,
  scheduleCatalogueRefresh,
  claim(group) {
    archiveGroup = group;
    claimArchive(group);
    syncCameraSessions();
  },
  holds: group => archiveGroup === group,
  release() {
    archiveGroup = undefined;
    claimArchive(undefined);
    if (pageActive) syncCameraSessions();
  },
  browse(camera) {
    closeCardReview();
    void archive.open(camera, () => canUseNativeActions(camera) && devices.get(camera.id) === camera);
  },
};

/** @param {Camera} camera */
function toggleFullscreen(camera) {
  reorder.cancel();
  if (camera.catalogPending && !camera.player && !camera.fullscreen.active) return;
  void camera.fullscreen.toggle();
}

const observer = new IntersectionObserver(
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

/** @param {Camera} camera @param {{alias?: string | undefined, room?: string | undefined}} presentation */
function setPresentation(camera, { alias = '', room = '' }) {
  camera.alias = alias;
  camera.room = room;
  camera.name = alias || camera.sourceName;
  camera.card.setAttribute('aria-label', camera.name);
  camera.card.dataset.room = room;
  camera.buttons.edit.textContent = camera.name;
  if (canControl) label(camera.buttons.edit, 'עריכת שם וחדר', camera.name);
  label(camera.buttons.previous, 'הזז לפני המצלמה הקודמת', camera.name);
  label(camera.buttons.next, 'הזז אחרי המצלמה הבאה', camera.name);
  label(camera.buttons.more, 'פעולות מצלמה', camera.name);
  label(camera.buttons.settings, 'הגדרות', camera.name);
}

/** @param {Camera} camera */
function editPresentation(camera) {
  if (!editor || camera.catalogPending) return;
  const rooms = [...new Set([...devices.values()].map(item => item.room).filter(Boolean))];
  editor.open({ id: camera.id, alias: camera.alias, name: camera.sourceName, room: camera.room, rooms });
}

let presentationRevision = 0;
const presentationConflict =
  'שם המצלמה או החדר שונו במחשב אחר. ההגדרה המסונכרנת מוצגת כעת. לפתיחת עריכה מחדש, לחצו על שם המצלמה.';

/** @param {string} id @param {{alias: string, room: string}} fields */
async function savePresentation(id, fields) {
  const camera = devices.get(id);
  if (!camera || camera.catalogPending) return 'לא ניתן לשמור עד לאימות המצלמה.';
  try {
    const signal = AbortSignal.timeout(5000);
    const response = await checked(
      fetch(mount + '/api/cameras/' + id + '/presentation', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'presentation' },
        body: JSON.stringify(fields),
        signal,
      }),
    );
    const presentation = decodePresentation(await readJson(response, signal, 64 * 1024));
    presentationRevision++;
    if (devices.get(id) === camera) {
      setPresentation(camera, presentation);
      updateTile(camera);
      renderOrder();
      updateShortcutChoices();
    }
  } catch (error) {
    const { code } = /** @type {{code?: string}} */ (error);
    if (code === 'presentationConflict') return presentationConflict;
    return code === 'presentationInvalid' ? 'הגדרות המצלמה פגומות. הקובץ המקורי נשמר.' : 'השמירה נכשלה. נסו שוב.';
  }
}

async function refreshPresentation() {
  if (!pageActive || document.hidden || !devices.size || refreshing) return;
  const before = presentationRevision;
  try {
    const signal = AbortSignal.timeout(3500);
    const response = await checked(fetch(mount + '/api/cameras/presentation', { cache: 'no-store', signal }));
    const { labels, issue } = /** @type {{labels?: Record<string, unknown>, issue?: unknown}} */ (
      await readJson(response, signal, 768 * 1024)
    );
    if (
      !pageActive ||
      before !== presentationRevision ||
      !labels ||
      Array.isArray(labels) ||
      typeof labels !== 'object'
    )
      return;
    const updates = [...devices.values()].map(camera => ({
      camera,
      value: decodePresentation(labels[camera.layoutId] ?? { alias: '', room: '' }),
    }));
    if (issue === 'presentationConflict') reportCatalogIssue(presentationConflict);
    if (issue === 'presentationInvalid' || issue === 'presentationUnreadable') return;
    let changed = false;
    for (const { camera, value } of updates) {
      if (camera.alias === value.alias && camera.room === value.room) continue;
      changed = true;
      setPresentation(camera, value);
      updateTile(camera);
    }
    if (changed) {
      renderOrder();
      updateShortcutChoices();
      syncPresentation();
    }
  } catch {
    /* The catalogue and current playback are kept until the next successful read. */
  }
}

setInterval(refreshPresentation, 5000);

/**
 * @param {string} id
 * @param {string} name
 * @param {string} layoutId
 * @param {{alias?: string | undefined, room?: string | undefined}} presentation
 */
function buildCard(id, name, layoutId, presentation) {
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
    const wasOpen = tileActionsCamera === camera;
    closeTileActions();
    if (!wasOpen) {
      tileActionsCamera = camera;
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
      if (talkSoundId !== undefined || (camera.catalogPending && !liveSound(camera, talkSoundId))) return;
      camera.soundEnabled = !liveSound(camera, talkSoundId);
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
        if (talkSoundId !== id) devices.get(talkSoundId)?.talk.stop();
        talkSoundId = id;
        camera.audioBlocked = false;
      } else if (talkSoundId === id) talkSoundId = undefined;
      for (const tile of devices.values()) updateTile(tile);
    },
    () => {
      if (!canUseNativeActions(camera) || !camera.native || !camera.player || !camera.wanted) return;
      clearPlayback(camera, true);
      setWanted(camera, true, true);
      reconcile();
    },
    () => canControl && canUseNativeActions(camera),
    talkCoordinator,
    {
      consume() {
        const mode = talkProbeMode;
        talkProbeMode = 'off';
        settings.update({ talkProbe: talkProbeMode });
        discardTalkProbe();
        return mode === '20' ? 20 : mode === '40' ? 40 : undefined;
      },
      received: receiveTalkProbe,
    },
    mount,
    {
      prepare() {
        if (!camera.features?.talkWideband || focusId === id) return false;
        void camera.fullscreen.close(false).then(() => requestFocus(id));
        return true;
      },
    },
  );
  setPresentation(camera, presentation);
  const { buttons } = camera;
  if (!canControl) buttons.edit.removeAttribute('aria-haspopup');
  const timeline = camera.timeline;
  timeline.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse') return;
    if (cardReview?.camera !== camera)
      openCardReview(camera, camera.fullscreen.active, { passive: true })?.revealTimeline();
    if (cardReview?.camera === camera) scheduleCatalogueRefresh(400);
  });
  timeline.addEventListener('click', () => {
    openCardReview(camera, camera.fullscreen.active)?.toggleTimeline();
    scheduleCatalogueRefresh(400);
  });
  camera.recording = bindLiveRecording(camera, liveTab, {
    mount,
    source: () =>
      (canControl && pageActive && camera.live && !camera.archivePaused && camera.player?.recordingSource) || undefined,
    includeAudio: () => recordAudio,
    unavailable() {
      if (!canControl || (!camera.features?.liveRecording && !camera.features?.go2rtcRecording)) return;
      if (!camera.wanted) return 'הפעילו את השידור כדי להקליט';
      if (!camera.live) return 'ממתין לשידור';
      if (!camera.native && !camera.features?.go2rtcRecording) return 'הקלטה זמינה בחיבור Xiaomi ישיר';
      return 'המדיה בשידור הזה אינה זמינה להקלטה';
    },
  });
  camera.fullscreen = bindFullscreen(card, buttons.fullscreen, active => {
    fullscreenId = active ? id : undefined;
    closeTileActions();
    updateSizeAvailability(camera);
    if (!pageActive) return;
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

const cameraLayout = bindCameraLayout(grid, () => {
  const byLayout = new Map([...devices.values()].map(camera => [camera.layoutId, camera.card]));
  const priority = [...new Set([...savedRoomOrder(), ...preferences.large])];
  return priority.flatMap(id => byLayout.get(id) ?? []);
});
const reorder = bindCameraReorder(grid, {
  enabled: () =>
    pageActive && !focusId && !fullscreenId && roomOrder().length > 1 && (window.visualViewport?.scale ?? 1) <= 1.001,
  commit: commitOrder,
});

/** @param {Camera} camera */
const matchesRoom = camera => !roomFilter || camera.room === roomFilter;
const savedRoomOrder = () =>
  (roomFilter && Object.hasOwn(preferences.roomOrders, roomFilter) && preferences.roomOrders[roomFilter]) || [];
function roomOrder() {
  if (!roomFilter) return order;
  const cameras = camerasOf(order).filter(matchesRoom);
  return orderCameraInventory(
    cameras,
    savedRoomOrder(),
    cameras.map(camera => camera.id),
  );
}
const roomNavigation = byId('camera-room-filter');

function renderRoomNavigation() {
  const rooms = [
    ...new Set(
      camerasOf(order)
        .map(camera => camera.room)
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b, 'he'));
  if (!rooms.includes(roomFilter)) roomFilter = '';
  roomNavigation.hidden = !!shortcut || !order.length;
  const tabs = /** @type {HTMLButtonElement[]} */ ([...roomNavigation.children]);
  const buttons = new Map(tabs.map(tab => [tab.dataset.room ?? '', tab]));
  const choices = ['', ...rooms];
  for (const [name, button] of buttons) if (!choices.includes(name)) button.remove();
  choices.forEach((name, index) => {
    const button = buttons.get(name) ?? document.createElement('button');
    button.type = 'button';
    button.className = 'camera-room-tab';
    button.dataset.room = name;
    button.textContent = name || 'הכל';
    button.dir = 'auto';
    button.setAttribute('aria-pressed', String(roomFilter === name));
    if (roomNavigation.children[index] !== button)
      roomNavigation.insertBefore(button, roomNavigation.children[index] ?? null);
  });
}

roomNavigation.addEventListener('click', event => {
  /** @type {HTMLElement | null} */
  const tab = /** @type {Element} */ (event.target).closest('button[data-room]');
  const room = tab?.dataset.room;
  if (room === undefined || room === roomFilter) return;
  roomFilter = room;
  focusRequest?.abort();
  if (focusId) setFocus(undefined);
  renderOrder();
  syncPresentation();
});

function renderOrder() {
  reorder.cancel();
  renderRoomNavigation();
  paintOrder();
}

function paintOrder() {
  const ids = focusId ? [focusId] : roomOrder();
  const positions = new Map(ids.map((id, index) => [id, index]));
  for (const camera of devices.values()) {
    const index = positions.get(camera.id);
    camera.card.hidden = index === undefined;
    camera.buttons.previous.disabled = !index || Boolean(camera.catalogPending);
    camera.buttons.next.disabled = index === undefined || index === ids.length - 1 || Boolean(camera.catalogPending);
  }
  if (tileActionsCamera?.card.hidden) closeTileActions();
  /** @param {Element | null} card */
  const cardAfter = card => /** @type {HTMLElement | null} */ (card);
  let reference = cardAfter(grid.firstElementChild);
  for (const id of ids) {
    const card = devices.get(id)?.card;
    if (!card) continue;
    while (reference?.hidden) reference = cardAfter(reference.nextElementSibling);
    if (card === reference) reference = cardAfter(card.nextElementSibling);
    else if (card.parentElement === grid && typeof grid.moveBefore === 'function') grid.moveBefore(card, reference);
    else grid.insertBefore(card, reference);
  }
  cameraLayout.update();
}

function updateShortcutChoices() {
  settings.update({ shortcuts: [...devices.values()].map(camera => ({ id: camera.layoutId, name: camera.name })) });
}

/** @param {CameraRow[]} cameras @param {import('./camera-inventory.js').Inventory['sources']} sources */
function applyCatalogRows(cameras, sources, preview = false) {
  if (shortcut) cameras = cameras.filter(camera => (camera.layoutId ?? camera.id) === shortcut);
  reorder.cancel();
  const previousOrder = order.length ? camerasOf(order).map(camera => camera.layoutId) : preferences.order;
  const changes = inventoryChanges([...devices.values()], cameras, sources);
  for (const camera of camerasOf(changes.pending)) setCatalogPending(camera, true);
  for (const camera of camerasOf(changes.removed)) {
    const { id } = camera;
    if (tileActionsCamera === camera) closeTileActions();
    observer.unobserve(camera.card);
    camera.locating?.abort();
    camera.controlOpening?.abort();
    camera.cancelMove();
    void releaseControl(camera);
    archive.closeCamera(camera);
    editor?.close(id);
    clearTimeout(camera.retryTimer);
    clearPlayback(camera);
    if (cardReview?.camera === camera) closeCardReview();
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
      camera.card.hidden = !!focusId;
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
    if (inventoryAvailable) {
      if (cardReview?.camera === camera && (!features?.recordings || camera.features?.group !== features.group))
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
  order = orderCameraInventory(
    [...devices.values()],
    previousOrder,
    cameras.map(row => row.id),
  );
  renderOrder();
  updateShortcutChoices();
  byId('empty').hidden = !!order.length;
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
    if (cardReview?.camera === camera) closeCardReview();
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

/** @param {string} id @param {number} offset */
function moveCamera(id, offset) {
  const ids = roomOrder();
  const index = ids.indexOf(id);
  const destination = index + offset;
  if (index < 0 || destination < 0 || destination >= ids.length) return;
  const next = ids.filter(other => other !== id);
  next.splice(destination, 0, id);
  commitOrder(next, id);
}

/** @param {string[]} ids @param {string} id */
function commitOrder(ids, id) {
  const activeControl = document.activeElement;
  const keys = camerasOf(ids).map(camera => camera.layoutId);
  const moved = devices.get(id);
  if (roomFilter) {
    preferences.roomOrders = { ...preferences.roomOrders, [roomFilter]: [...new Set([...keys, ...savedRoomOrder()])] };
  } else {
    order = ids;
    const large = preferences.large;
    preferences.large = new Set([...keys.filter(key => large.has(key)), ...large]);
  }
  savePreferences();
  renderOrder();
  if (!moved) return;
  if (activeControl instanceof HTMLButtonElement && activeControl.disabled) {
    const { previous, next } = moved.buttons;
    (activeControl === previous ? next : previous).focus();
  }
  byId('layout-announcement').textContent = moved.name + ' · מיקום ' + (ids.indexOf(id) + 1);
}

/** @param {string} message */
function reportCatalogIssue(message) {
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

async function refreshCatalog() {
  if (refreshing || !pageActive) return;
  clearTimeout(catalogRetry);
  catalogRetry = undefined;
  refreshing = true;
  button('refresh').disabled = true;
  let cancelled = false;
  try {
    cancelled =
      (await inventoryReader.read(
        4500,
        ({ cameras, presentationIssue, go2rtcAvailable, inventoryAvailable: inventoryReady, sources }) => {
          catalogReadyMs ??= Math.round(performance.now());
          const previouslyAvailable = new Set(
            [...devices.values()].filter(camera => engineChoice(camera).available).map(camera => camera.id),
          );
          inventoryAvailable = inventoryReady;
          settings.update({
            recordAudioAvailable:
              canControl &&
              inventoryReady &&
              cameras.some(
                camera =>
                  camera.features?.liveRecording ||
                  camera.features?.go2rtcRecording ||
                  camera.features?.archiveRecording,
              ),
          });
          catalogNeedsRefresh = !go2rtcAvailable || !inventoryAvailable;
          catalogOrder = cameras.map(camera => camera.id);
          applyCatalogRows(cameras, sources);
          for (const group of selectedLenses.keys())
            if (![...devices.values()].some(camera => camera.features?.group === group)) selectedLenses.delete(group);
          for (const [group, id] of xiaomiGroups)
            if (devices.get(id)?.features?.group !== group) xiaomiGroups.delete(group);
          if (order.length && !catalogNeedsRefresh) savePreferences();
          for (const camera of devices.values()) {
            if (!previouslyAvailable.has(camera.id) && engineChoice(camera).available && camera.retryTimer) {
              clearTimeout(camera.retryTimer);
              camera.retryTimer = undefined;
            }
          }
          syncCardReviewFullscreen();
          syncPresentation();
          presentationRevision++;
          reportCatalogIssue(
            presentationIssue === 'presentationConflict'
              ? presentationConflict
              : presentationIssue === 'presentationInvalid'
                ? 'חלק מהגדרות שמות המצלמות והחדרים פגומות. הקובץ המקורי נשמר.'
                : presentationIssue === 'presentationUnreadable'
                  ? 'קובץ שמות המצלמות והחדרים אינו נגיש.'
                  : !go2rtcAvailable
                    ? 'go2rtc אינו זמין כרגע.'
                    : !inventoryAvailable
                      ? 'פרטי חיבור Xiaomi אינם זמינים כרגע.'
                      : '',
          );
          if (focusId && !devices.has(focusId)) setFocus(undefined);
          byId('empty').hidden = !!order.length;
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
    inventoryAvailable = false;
    settings.update({ recordAudioAvailable: false });
    focusRequest?.abort();
    reorder.cancel();
    for (const camera of devices.values()) setCatalogPending(camera, true);
    reportCatalogIssue(order.length ? 'רשימת המצלמות לא התעדכנה.' : '');
    byId('empty').hidden = !!order.length;
    byId('empty-title').textContent = 'רשימת המצלמות אינה זמינה';
    byId('empty-detail').textContent = 'הפעילו את Start.cmd במחשב ונסו שוב.';
  } finally {
    byId('try-again').hidden = false;
    refreshing = false;
    if (pageActive && !document.hidden)
      catalogRetry = setTimeout(refreshCatalog, cancelled ? 0 : catalogNeedsRefresh ? 15000 : 45000);
    reconcile();
    scheduleCatalogueRefresh(4000);
  }
}

/** @param {number} delay */
function scheduleCatalogueRefresh(delay) {
  if (shortcut || mount || !pageActive || document.hidden || catalogueWarmup) return;
  const wakeAt = performance.now() + delay;
  if (wakeAt >= catalogueWakeAt) return;
  clearTimeout(catalogueWarmupTimer);
  catalogueWakeAt = wakeAt;
  catalogueWarmupTimer = setTimeout(() => {
    clearCatalogueWakeup();
    void warmCatalogue();
  }, delay);
}

function clearCatalogueWakeup() {
  clearTimeout(catalogueWarmupTimer);
  catalogueWarmupTimer = undefined;
  catalogueWakeAt = Infinity;
}

async function warmCatalogue() {
  if (mount || !pageActive || document.hidden || !inventoryAvailable || catalogueWarmup || archive.active) return;
  const now = performance.now();
  const showing = cardReview?.timelineVisible ? cardReview.camera : undefined;
  const cameras = [...devices.values()];
  const occupiedGroups = new Set(
    cameras
      .filter(camera => camera.wanted || camera.player)
      .map(camera => camera.features?.group)
      .filter(Boolean),
  );
  /** @type {{camera: Camera, viaLive: boolean, nextAt: number, priority: number}[]} */
  const candidates = [];
  for (const camera of cameras) {
    const power = cameraPower.get(camera.features?.group);
    if (
      power?.busy ||
      power?.on === false ||
      power?.on === null ||
      camera.features?.powerPending ||
      !isDisplayed(camera) ||
      !canUseNativeActions(camera) ||
      camera.features?.addressStatus !== 'ready' ||
      isArchived(camera)
    )
      continue;
    const live =
      camera.features.catalogLiveTrial &&
      camera.native &&
      !camera.sharedNative &&
      camera.live &&
      camera.catalogUnsupportedPlayer !== camera.player;
    const idle =
      camera.features.catalogWarmup && !camera.wanted && !camera.player && !occupiedGroups.has(camera.features.group);
    if (!live && !idle) continue;
    const nextAt = live
      ? Math.max(camera.catalogLiveAfter ?? 0, (camera.liveSince ?? 0) + 1500)
      : (camera.catalogIdleAfter ?? 0);
    const priority = camera === showing || camera.id === focusId || camera.id === fullscreenId ? 0 : live ? 1 : 2;
    candidates.push({ camera, viaLive: Boolean(live), nextAt, priority });
  }
  const candidate = candidates
    .filter(value => value.nextAt <= now)
    .sort((a, b) => a.priority - b.priority || a.nextAt - b.nextAt)[0];
  if (!candidate) {
    if (candidates.length)
      scheduleCatalogueRefresh(Math.max(100, Math.min(...candidates.map(value => value.nextAt)) - now));
    return;
  }
  const { camera, viaLive } = candidate;
  const action = viaLive ? 'catalog-live' : 'catalog-warmup';
  const deadline = viaLive ? 'catalogLiveAfter' : 'catalogIdleAfter';
  const player = camera.player;
  const controller = new AbortController();
  catalogueWarmup = { controller, camera, viaLive };
  let retry = 30000;
  let cacheChanged = false;
  camera.review?.backgroundChanged();
  try {
    /** @type {Record<string, string>} */
    const headers = { 'X-Camera-Action': action };
    const body = viaLive ? JSON.stringify({ view: camera.owner, tab: liveTab }) : undefined;
    if (body) headers['Content-Type'] = 'application/json';
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(58000)]);
    const response = await fetch('/api/devices/' + camera.id + '/' + action, {
      method: 'POST',
      headers,
      ...(body && { body }),
      signal,
    });
    const result = /** @type {{status?: string, retryInMs?: number, reason?: string, error?: string}} */ (
      await readJson(response, signal, 1024 * 1024)
    );
    if (
      response.ok &&
      ['refreshed', 'fresh', 'deferred'].includes(result.status ?? '') &&
      result.retryInMs !== undefined &&
      Number.isFinite(result.retryInMs)
    ) {
      retry = Math.min(300000, Math.max(1000, result.retryInMs));
      cacheChanged = result.status !== 'deferred';
      if (!viaLive && result.status === 'deferred' && result.reason === 'connectionCooldown') {
        reserveCatalogConnectionRetry(camera, [...devices.values()], performance.now() + retry);
      }
    } else if (viaLive && ['unsupported', 'sessionExpired'].includes(result.error ?? '') && camera.player === player) {
      camera.catalogUnsupportedPlayer = player;
    }
  } catch {
    /* The catalogue panel keeps its saved data and manual refresh. */
  } finally {
    camera[deadline] = Math.max(camera[deadline] ?? 0, performance.now() + retry + Math.random() * 1000);
    catalogueWarmup = undefined;
    camera.review?.backgroundChanged(cacheChanged);
    scheduleCatalogueRefresh(350);
  }
}

const editor = canControl ? mountCameraEditor(byId('camera-edit-controls'), savePresentation) : undefined;
const account = mount ? undefined : mountCameraAccount(byId('camera-account-controls'), () => void refreshCatalog());
if (!canControl) byId('edit-camera-guide').hidden = true;
const settings = mountCameraSettings(
  byId('camera-settings-controls'),
  byId('camera-columns-controls'),
  {
    columns: preferences.columns,
    engine: preferences.engine,
    policy: preferences.policy,
    audioByDefault: preferences.audioByDefault,
    volume: preferences.volume,
    dualView: preferences.dualView,
    resumeSelection: preferences.resumeSelection,
    layouts: preferences.layouts,
    quality: liveQualityPreference.defaultValue,
    canControl,
    localAccount: !!account,
  },
  {
    columns(value) {
      reorder.cancel();
      preferences.columns = grid.dataset.columns = value;
      settings.update({ columns: value });
      for (const camera of devices.values()) updateSizeAvailability(camera);
      cameraLayout.update();
      savePreferences();
    },
    engine(value) {
      if (!engines.has(value)) return;
      preferences.engine = value;
      settings.update({ engine: value });
      xiaomiGroups.clear();
      for (const camera of devices.values()) if (camera.wanted) setWanted(camera, true, true);
      savePreferences();
      syncPresentation();
    },
    quality(value) {
      if (!canControl) return;
      const saved = liveQualityPreference.setAll(value);
      refreshLiveQualityPreferences(
        saved ? 'הבחירה הוחלה על כל המצלמות.' : 'הבחירה הוחלה בתצוגה זו, אך לא ניתן לשמור אותה בדפדפן.',
      );
    },
    dualView(value) {
      preferences.dualView = value;
      settings.update({ dualView: value });
      savePreferences();
      syncPresentation();
    },
    audio(value) {
      preferences.audioByDefault = value;
      settings.update({ audioByDefault: value });
      for (const camera of devices.values()) {
        camera.soundEnabled = value;
        camera.audioBlocked = false;
        updateTile(camera);
        if (camera.soundEnabled && camera.live && !camera.archivePaused) camera.player?.resume();
      }
      if (cardReview?.claimed) cardReview.setDefaultAudio(value);
      savePreferences();
    },
    volume(value) {
      preferences.volume = value;
      settings.update({ volume: value });
      for (const item of devices.values()) {
        item.archiveVolume = undefined;
        updateTile(item);
      }
    },
    saveVolume: savePreferences,
    resume(value) {
      preferences.resumeSelection = value;
      settings.update({ resumeSelection: value });
      if (!value) preferences.selected.clear();
      savePreferences();
    },
    policy(value) {
      if (!policies.has(value)) return;
      preferences.policy = value;
      settings.update({ policy: value });
      savePreferences();
      syncVisibility();
    },
    resetLayout() {
      preferences.columns = grid.dataset.columns = 'auto';
      preferences.large.clear();
      preferences.roomOrders = {};
      settings.update({ columns: 'auto' });
      order = orderCameraInventory([...devices.values()], [], catalogOrder);
      renderOrder();
      for (const camera of devices.values()) updateTile(camera);
      cameraLayout.update();
      savePreferences();
      byId('layout-announcement').textContent = 'הפריסה אופסה';
    },
    reorder() {
      editing = !editing;
      settings.update({ editing });
      byId('reorder-hint').hidden = !editing;
      grid.classList.toggle('is-editing', editing);
      renderOrder();
      settings.close(true);
    },
    loadLayout(name) {
      const layout = preferences.layouts.find(item => item.name === name);
      if (!layout) return;
      order = orderCameraInventory([...devices.values()], layout.order, catalogOrder);
      preferences.columns = grid.dataset.columns = layout.columns;
      preferences.large = new Set(layout.large);
      if (layout.roomOrders) preferences.roomOrders = layout.roomOrders;
      settings.update({ columns: layout.columns });
      renderOrder();
      for (const camera of devices.values()) updateTile(camera);
      cameraLayout.update();
      savePreferences();
      reconcile();
    },
    saveLayout(name) {
      if (!name) return 'הזינו שם לפריסה.';
      if (!order.length) return 'טענו את תצוגת המצלמות לפני שמירת הפריסה.';
      if (preferences.layouts.length >= layoutLimit) return 'אפשר לשמור עד שש פריסות. מחקו פריסה כדי לשמור אחת חדשה.';
      if (preferences.layouts.some(layout => layout.name === name)) return 'כבר קיימת פריסה בשם הזה.';
      const layout = {
        name,
        columns: preferences.columns,
        order: camerasOf(order).map(camera => camera.layoutId),
        large: [...preferences.large],
        roomOrders: preferences.roomOrders,
      };
      preferences.layouts = [...preferences.layouts, layout];
      settings.update({ layouts: preferences.layouts });
      savePreferences();
      byId('layout-announcement').textContent = 'הפריסה נשמרה';
    },
    deleteLayout(name) {
      preferences.layouts = preferences.layouts.filter(layout => layout.name !== name);
      settings.update({ layouts: preferences.layouts });
      savePreferences();
      byId('layout-announcement').textContent = 'הפריסה השמורה נמחקה';
    },
    checkService: () => void serviceCheck.run(),
    playbackReport: savePlaybackReport,
    openAccount: () => account?.open(),
    talkProbe: mode => {
      talkProbeMode = mode;
      settings.update({ talkProbe: mode });
    },
    saveTalkProbe,
    recordAudio: value => {
      recordAudio = value;
      settings.update({ recordAudio: value });
    },
  },
);
grid.dataset.columns = preferences.columns;

function refreshLiveQualityPreferences(message = '') {
  settings.update({ quality: liveQualityPreference.defaultValue, qualityMessage: message });
  for (const camera of devices.values()) {
    camera.quality.setValue(liveQualityPreference.valueFor(camera.layoutId));
    updateQuality(camera);
    void applyLiveQuality(camera, true);
  }
}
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

const serviceCheck = createServiceCheck({ mount, update: state => settings.update(state), active: () => pageActive });
function saveTalkProbe() {
  if (!talkProbe) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(talkProbe)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'homehub-talk-lab.json';
  link.click();
  discardTalkProbe();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
/** @type {AbortController | undefined} */
let playbackRequest;
async function savePlaybackReport() {
  if (playbackRequest || !pageActive) return;
  const channels = camerasOf(order).flatMap((camera, index) => {
    const metrics = camera.player ? playbackMetrics(camera) : camera.lastPlayback;
    if (!metrics || !camera.playbackTotals) return [];
    const totals = { ...camera.playbackTotals, failures: { ...camera.playbackTotals.failures } };
    if (camera.player) addPlaybackTotals(totals, metrics);
    return [
      {
        slot: index + 1,
        active: Boolean(camera.player),
        ...metrics,
        totals,
        talk: camera.talk.metrics(),
        previousAttempt: camera.player ? (camera.lastPlayback ?? null) : null,
      },
    ];
  });
  const request = new AbortController();
  playbackRequest = request;
  settings.update({ playbackBusy: true });
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4500)]);
    const go2rtcVersion = await fetch(mount + '/health', { signal })
      .then(response => (response.ok ? readJson(response, signal, 256 * 1024) : null))
      .then(health => {
        const version = /** @type {{go2rtc?: {version?: string | null}} | null} */ (health)?.go2rtc?.version ?? '';
        return /^v?\d+(?:\.\d+){1,3}$/.test(version) ? version : null;
      })
      .catch(() => null);
    if (request.signal.aborted) return;
    const batch = allStreams
      ? {
          firstMs: allStreams.firstMs,
          allMs: allStreams.allMs,
          requested: allStreams.requested,
          eligible: allStreams.eligible,
          unavailable: allStreams.requested - allStreams.eligible - allStreams.alternates,
          alternateLenses: allStreams.alternates,
          blocked: [...allStreams.remaining].filter(id => devices.get(id)?.recoveryBlocked).length,
          presented: allStreams.eligible - allStreams.remaining.size,
          cancelled: allStreams.cancelled,
        }
      : null;
    const report = {
      schemaVersion: 2,
      go2rtcVersion,
      catalogReadyMs,
      firstLiveFrameMs,
      batch,
      activePlayers: channels.filter(channel => channel.active).length,
      channels,
    };
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    link.download = 'homehub-camera-playback.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  } finally {
    if (playbackRequest === request) {
      playbackRequest = undefined;
      settings.update({ playbackBusy: false });
    }
  }
}
byId('start-all').addEventListener('click', () => {
  focusRequest?.abort();
  if (focusId) setFocus(undefined);
  allStreams = undefined;
  for (const camera of devices.values()) setWanted(camera, true);
  const available = camerasOf(order).filter(camera => engineChoice(camera).available);
  const eligible = available.filter(camera => !alternateLens(camera));
  const remaining = new Set(eligible.filter(camera => !camera.live).map(camera => camera.id));
  allStreams = {
    startedAt: performance.now(),
    requested: order.length,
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
  focusRequest?.abort();
  closeCardReview();
  for (const camera of devices.values()) {
    camera.focusAutoplay = false;
    setWanted(camera, false);
  }
  if (preferences.resumeSelection) savePreferences();
  reconcile();
});
byId('leave-focus').addEventListener('click', () => {
  focusRequest?.abort();
  setFocus(undefined);
});
byId('focus-previous').addEventListener('click', () => {
  const ids = roomOrder();
  void requestFocus(ids[ids.indexOf(focusId ?? '') - 1]);
});
byId('focus-next').addEventListener('click', () => {
  const ids = roomOrder();
  void requestFocus(ids[ids.indexOf(focusId ?? '') + 1]);
});
byId('retry-direct').addEventListener('click', () => {
  const camera = devices.get(focusId);
  if (!camera) return;
  setWanted(camera, true, true);
  syncPresentation();
});
byId('refresh').addEventListener('click', refreshCatalog);
byId('try-again').addEventListener('click', refreshCatalog);
function syncVisibility() {
  if (document.hidden) {
    reorder.cancel();
    closeTileActions();
  }
  clearTimeout(hiddenTimer);
  backgroundPaused = false;
  if (preferences.policy === 'economy' && document.hidden) {
    hiddenTimer = setTimeout(() => {
      if (!document.hidden || !pageActive) return;
      backgroundPaused = true;
      syncCameraSessions();
    }, 60000);
  }
  syncCameraSessions();
  if (document.hidden) {
    catalogueWarmup?.controller.abort();
    clearCatalogueWakeup();
    clearTimeout(catalogRetry);
    catalogRetry = undefined;
  } else void refreshCatalog();
}
document.addEventListener('visibilitychange', syncVisibility);
window.addEventListener('focus', () => {
  cardReview?.checkCache();
  for (const camera of devices.values()) {
    if (isDisplayed(camera) && !camera.archivePaused) camera.player?.resume?.();
  }
});
for (const type of ['pointerdown', 'focusin'])
  document.addEventListener(type, event => {
    if (
      tileActionsCamera &&
      event.target instanceof Element &&
      event.target.closest('.tile-action-stack') !== tileActionsCamera.actionPanel.parentElement
    )
      closeTileActions();
  });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && tileActionsCamera) {
    event.preventDefault();
    closeTileActions(true);
  }
  if (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    focusId &&
    !fullscreenId &&
    !archive.active &&
    !document.querySelector('dialog[open]')
  )
    setFocus(undefined);
});
window.addEventListener('pagehide', () => {
  pageActive = false;
  closeTileActions();
  deviceSettings.close();
  editor?.close();
  settings.close();
  serviceCheck.cancel();
  playbackRequest?.abort();
  playbackRequest = undefined;
  settings.update({ playbackBusy: false });
  discardTalkProbe();
  inventoryReader.cancel();
  if (dialog('camera-power-confirm').open) dialog('camera-power-confirm').close('cancel');
  catalogueWarmup?.controller.abort();
  clearCatalogueWakeup();
  closeCardReview();
  focusRequest?.abort();
  for (const camera of devices.values()) {
    void camera.fullscreen.close(false);
    camera.recording.suspend();
    camera.controlOpening?.abort();
    void releaseControl(camera);
  }
  if (allStreams?.remaining.size) allStreams.cancelled = true;
  clearTimeout(hiddenTimer);
  clearTimeout(catalogRetry);
  catalogRetry = undefined;
  clearTimeout(queueTimer);
  queueTimer = undefined;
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
  pageActive = true;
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

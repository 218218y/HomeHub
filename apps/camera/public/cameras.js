import { createMsePlayer, observeLiveFrames } from './mse-player.js';
import { shouldLocateAfterTransport, reserveAddressLookup, reserveCatalogConnectionRetry, nativeStablePlaybackMs, canVerifyRejectedAddress, verifiedAddressRetry, exclusiveLens, groupLocationInProgress, liveEngine, liveSound, nativeBusy, recoverNative, savedDualView, savedLiveEngine, savedStreamPolicy, suspendLive } from './live-policy.js';
import { attachZoom } from './video-zoom.js';
import { bindPlaybackActivity, bindLiveQuality } from './playback-controls.js';
import { createLiveQualityPreference, bindDefaultLiveQuality, liveQualityKey } from './live-quality-preference.js';
import { bindMove, createArchive } from './camera-tools.js';
import { localParts } from './archive-timeline.js';
import { archiveController } from './archive-controller.js';
import { bindFullscreen } from './archive-presentation.js';
import { checked } from './camera-http.js';
import { claimArchive, watchArchives } from './archive-presence.js';
import { shortcutMode, localShortcutSettings, readShortcuts, setShortcut, validShortcutId, observeShortcutSize, shortcutLimit } from './home-shortcuts.js';
import { layoutState } from './browser-state.js';
import { columns as columnOptions, layoutKey as storageKey, parseLayout, defaultCameraAudio } from './layout-preference.js';
import { mount } from './runtime.js';
import { bindLiveTalk, supportsLiveTalk, createTalkCoordinator } from './live-talk.js';
import { bindLiveRecording } from './live-recording.js';
import { bindCameraReorder } from './camera-reorder.js';
import { bindCameraLayout } from './camera-layout.js';

const byId = id => document.getElementById(id);
// A mount is a transport, not a permission. Fail closed for a mounted page
// without a role (including an older gateway). Local access is unchanged.
const canControl = !mount || document.querySelector('meta[name="homehub-gateway-role"]')?.content === 'control';
const grid = byId('camera-grid');
const template = byId('camera-template');
const cameraEdit = byId('camera-edit');
let editedCamera;
const devices = new Map();
const cameraPower = new Map();
const selectedLenses = new Map();
const xiaomiGroups = new Map();
const streamTimeout = 22000;
const directStreamTimeout = 25000;
const stalledTimeout = 8000;
const streamStartInterval = 160;
const policies = new Set(['balanced', 'keep', 'economy']);
const engines = new Set(['go2rtc', 'xiaomi']);
const defaultPreferences = () => ({ columns: 'auto', order: [], large: new Set(), policy: 'keep', engine: 'xiaomi', volume: 100,
  audioByDefault: true, dualView: savedDualView(), groupRooms: true, resumeSelection: false, selected: new Set(), layouts: [] });
const layoutLimit = 6;
const shortcut = shortcutMode();
await layoutState;
const preferences = readPreferences();
let qualityStorage;
try { qualityStorage = localStorage; } catch { /* Storage is optional. */ }
const liveQualityPreference = createLiveQualityPreference(qualityStorage);
if (shortcut) {
  document.documentElement.dataset.homeShortcut = 'true';
  const surface = document.querySelector('.cameras-main');
  let stopSizing = observeShortcutSize(surface);
  window.addEventListener('pagehide', () => stopSizing());
  window.addEventListener('pageshow', event => { if (event.persisted) stopSizing = observeShortcutSize(surface); });
  Object.assign(preferences, { columns: '1', order: [], large: new Set(), groupRooms: false, resumeSelection: false, selected: new Set(), audioByDefault: false, policy: 'economy' });
}
let order = [];
let focusId;
let focusRequest;
const liveTab = crypto.randomUUID();
let talkSoundId;
const talkCoordinator = createTalkCoordinator();
let talkProbe;
let talkProbeTimer;
function discardTalkProbe() {
  clearTimeout(talkProbeTimer);
  talkProbe = undefined;
  byId('save-talk-probe').disabled = true;
}
function receiveTalkProbe(probe) {
  if (!pageActive) return;
  discardTalkProbe();
  talkProbe = probe;
  byId('save-talk-probe').disabled = false;
  talkProbeTimer = setTimeout(discardTalkProbe, 120000);
}
let fullscreenId;
let editing = false;
let refreshing = false;
let catalogNeedsRefresh = false;
let inventoryAvailable = false;
let catalogRetry;
let catalogIssue = '';
let pageActive = true;
let queueTimer;
let lastStreamStart = -Infinity;
let catalogReadyMs;
let firstLiveFrameMs;
let catalogueWarmup;
let catalogueWarmupTimer;
let catalogueWakeAt = Infinity;
let allStreams;
let modulePromise;
let moduleAttempt = 0;
let archiveGroup;
let archiveLiveId;
let cardReview;
let hiddenTimer;
let backgroundPaused = false;
let catalogOrder = [];
let otherArchives = new Set();
const archive = createArchive(byId('camera-archive'), camera => {
  const group = camera?.features.group;
  if (archiveGroup === group) return;
  archiveGroup = group;
  archiveLiveId = camera?.native && camera.live && !camera.sharedNative ? camera.id : undefined;
  claimArchive(archiveGroup);
  syncCameraSessions();
  if (!group) scheduleCatalogueRefresh(1800);
}, camera => {
  if (archiveLiveId !== camera.id) return;
  archiveLiveId = undefined;
  syncCameraSessions();
});
watchArchives(groups => {
  if (groups.size === otherArchives.size && [...groups].every(group => otherArchives.has(group))) return;
  otherArchives = groups;
  syncCameraSessions();
  scheduleCatalogueRefresh(1800);
});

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

function holdLastFrame(camera) {
  const video = camera.player.video;
  if (!video.videoWidth || !video.videoHeight) return;
  const frame = document.createElement('canvas');
  frame.width = Math.min(640, video.videoWidth);
  frame.height = Math.round(frame.width * video.videoHeight / video.videoWidth);
  frame.className = 'ptz-preview';
  frame.setAttribute('aria-hidden', 'true');
  try {
    frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
  } catch {
    return;
  }
  camera.preview?.remove();
  camera.preview = frame;
  camera.layer.after(frame);
}

function isArchived(camera) {
  const group = camera.features?.group;
  return group !== undefined && (group === archiveGroup || otherArchives.has(group));
}

function isSuspended(camera) {
  const solo = devices.get(fullscreenId || focusId);
  return suspendLive({
    archiveOwner: camera.id === archiveLiveId,
    archived: isArchived(camera),
    conflictingDevice: Boolean(solo && camera !== solo && usesNative(solo) && !usesShared(solo) && samePhysical(camera, solo)),
    policy: preferences.policy, background: backgroundPaused, reviewing: archiveGroup !== undefined && !cardReview?.claimed,
    otherControl: Boolean(focusId && solo && camera !== solo),
  });
}

function samePhysical(camera, other) {
  return camera.features?.group && camera.features.group === other.features?.group;
}

function groupPreference(camera) {
  return xiaomiGroups.has(camera.features?.group) ? 'xiaomi' : preferences.engine;
}

function wantsNative(camera) {
  return groupPreference(camera) === 'xiaomi' || focusId === camera.id;
}

function engineChoice(camera, control = focusId === camera.id) {
  if (camera.catalogPending) return { engine: camera.player ? camera.native ? 'xiaomi' : 'go2rtc' : preferences.engine, available: false };
  const peers = [...devices.values()].filter(other => other !== camera && samePhysical(camera, other));
  const preference = groupPreference(camera);
  return liveEngine({
    preference, control,
    supported: inventoryAvailable ? Boolean(camera.features?.direct && (window.ManagedMediaSource || window.MediaSource)) : undefined,
    useGroupGo2rtc: preference === 'xiaomi' && !xiaomiGroups.has(camera.features?.group) && !usesShared(camera) &&
      peers.length > 0 && camera.go2rtcAvailable && peers.every(other => other.go2rtcAvailable),
    go2rtcAvailable: camera.go2rtcAvailable,
    go2rtcConfigured: camera.go2rtcConfigured,
    groupGo2rtcConfigured: peers.some(other => other.go2rtcConfigured === true) ||
      (peers.every(other => other.go2rtcConfigured === false) ? false : null),
  });
}

function usesShared(camera) {
  return groupPreference(camera) === 'xiaomi' && preferences.dualView && camera.features?.sharedLive === true;
}

function usesNative(camera) {
  return engineChoice(camera).engine === 'xiaomi';
}

function alternateLens(camera) {
  if (!camera.features?.group || !usesNative(camera) || usesShared(camera)) return false;
  const peers = order.map(id => devices.get(id)).filter(other => other && samePhysical(camera, other) && usesNative(other));
  if (peers.length < 2) return false;
  const selected = exclusiveLens(peers, selectedLenses.get(camera.features.group), fullscreenId || focusId);
  return selected && selected !== camera;
}

function engineNotice(camera) {
  const shared = engineChoice(camera).reason === 'shared' ? ' · מצלמה מרובת ערוצים' : '';
  return shared + (camera.features?.missingFromAccount ? ' · חסרה ברשימת החשבון' : '');
}

function engineIssue({ engine, reason, available }) {
  if (available) return '';
  if (reason === 'groupGo2rtc') return 'העדשה אינה מוגדרת ב־go2rtc. אפשר להעביר את המצלמה ל־Xiaomi.';
  if (engine === 'go2rtc') return 'השידור דרך go2rtc אינו זמין כרגע.';
  return reason === 'unsupported' ? 'חיבור Xiaomi אינו זמין לערוץ זה. אפשר לבחור go2rtc בהגדרות.'
    : 'פרטי השידור הישיר אינם זמינים כרגע.';
}

function readPreferences() {
  try {
    const layout = parseLayout(localStorage.getItem(storageKey));
    return {
      columns: columnOptions.has(layout?.columns) ? layout.columns : 'auto',
      order: Array.isArray(layout?.order) ? layout.order.filter(id => typeof id === 'string') : [],
      large: new Set(Array.isArray(layout?.large) ? layout.large : []),
      policy: savedStreamPolicy(layout),
      engine: savedLiveEngine(layout),
      audioByDefault: defaultCameraAudio(layout),
      dualView: savedDualView(layout),
      groupRooms: layout?.groupRooms !== false,
      volume: Number.isInteger(layout?.volume) && layout.volume >= 0 && layout.volume <= 100 ? layout.volume : 100,
      resumeSelection: layout?.resumeSelection === true,
      selected: new Set(Array.isArray(layout?.selected) ? layout.selected.filter(id => typeof id === 'string') : []),
      layouts: Array.isArray(layout?.layouts) ? layout.layouts.filter(item =>
        typeof item?.name === 'string' && item.name.trim().length && item.name.length <= 32 &&
        columnOptions.has(item.columns) && Array.isArray(item.order) && Array.isArray(item.large) &&
        item.order.every(id => typeof id === 'string') && item.large.every(id => typeof id === 'string')).slice(0, layoutLimit) : [],
    };
  } catch {
    return defaultPreferences();
  }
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
    localStorage.setItem(storageKey, JSON.stringify({
      columns: preferences.columns,
      order: order.length ? order.map(id => devices.get(id).layoutId) : preferences.order,
      large: Array.from(preferences.large),
      policy: preferences.policy,
      policyVersion: 1,
      engine: preferences.engine,
      enginePreferenceVersion: 1,
      audioByDefault: preferences.audioByDefault,
      dualView: preferences.dualView,
      groupRooms: preferences.groupRooms,
      volume: preferences.volume,
      resumeSelection: preferences.resumeSelection,
      selected: Array.from(preferences.selected),
      layouts: preferences.layouts,
    }));
  } catch {
    // Layout remains usable when browser storage is blocked.
  }
}

function icon(button, name) {
  button.querySelector('use').setAttribute('href', mount + '/assets/icons.svg#' + name);
}

function label(button, text, name = '') {
  button.title = text;
  button.setAttribute('aria-label', name ? text + ' – ' + name : text);
}

function updateQuality(camera) {
  const { player, quality } = camera;
  const video = player?.video;
  const dimensions = camera.live && video?.videoWidth && video.videoHeight ? `${video.videoWidth}×${video.videoHeight}` : '';
  const requested = player && camera.attempt?.quality;
  quality.render({ dimensions, requested,
    original: camera.features?.originalHighProfile,
    pending: requested && requested !== requestedLiveQuality(camera),
    applying: Boolean(camera.attempt?.qualityApplying),
    failed: Boolean(camera.attempt?.qualityError && camera.attempt.qualityError === requestedLiveQuality(camera)),
    available: Boolean(canControl && camera.features?.liveQuality && (player ? camera.native : usesNative(camera)) &&
      !camera.catalogPending && !camera.card.classList.contains('archive-handoff')),
  });
}

function requestedLiveQuality(camera) {
  if (!camera.features?.liveQuality) return;
  if (camera.quality.value !== 'auto') return camera.quality.value;
  const width = camera.layer.clientWidth * Math.min(2, window.devicePixelRatio || 1);
  return width > 0 && width <= 520 && focusId !== camera.id && fullscreenId !== camera.id ? 'low' : 'high';
}

async function applyLiveQuality(camera, retry = false) {
  const attempt = camera.attempt, player = camera.player;
  if (!canControl || !attempt || !player || !camera.native || !camera.live || camera.archivePaused || camera.catalogPending ||
      camera.card.classList.contains('archive-handoff')) return;
  if (retry) attempt.qualityError = undefined;
  const desired = requestedLiveQuality(camera);
  if (!desired || (desired === attempt.quality && !attempt.qualityUnknown) || attempt.qualityApplying || attempt.qualityError === desired) return;
  attempt.qualityApplying = true;
  updateQuality(camera);
  try {
    const response = await fetch(mount + '/api/devices/' + camera.id + '/quality', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'quality' },
      body: JSON.stringify({ view: camera.owner, tab: liveTab, quality: desired }), signal: AbortSignal.timeout(12000) });
    if (!response.ok || (await response.json()).sent !== true) throw new Error('quality command rejected');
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

function updateTile(camera) {
  camera.recording?.render();
  const { card, buttons, name, wanted, player, live } = camera;
  const power = cameraPower.get(camera.features?.group);
  const off = power?.on === false || (!power && camera.features?.poweredOff === true);
  const powerPending = power?.on === null || (!power && camera.features?.powerPending);
  buttons.power.hidden = Boolean(!canControl || !canUseNativeActions(camera) || !camera.features?.power);
  buttons.power.disabled = Boolean(power?.busy);
  buttons.power.toggleAttribute('data-off', off);
  label(buttons.power, power?.busy ? 'בודק מצב הפעלה…' : off ? 'הפעל מצלמה' : powerPending ? 'בדוק מצב הפעלה' : 'מצב הפעלת מצלמה', name);
  const choice = engineChoice(camera);
  const pausedLens = alternateLens(camera);
  const groupBlocked = choice.reason === 'groupGo2rtc';
  const error = camera.error || (wanted && !player && !pausedLens && !groupBlocked ? engineIssue(choice) : '');
  if (camera.zoom) {
    const expanded = camera.id === (fullscreenId || focusId);
    if (!expanded && camera.zoomEnabled) camera.zoom.reset();
    camera.zoomEnabled = expanded;
    camera.layer.parentElement.classList.toggle('zoom-enabled', expanded);
  }
  const state = off ? 'off' : error ? 'error' : live ? 'live' : groupBlocked || pausedLens ? 'idle'
    : player || camera.retryTimer || camera.locating ? 'loading' : wanted ? 'waiting' : 'idle';
  const stateLabels = {
    error: 'החיבור נקטע', live: 'בשידור חי', loading: 'מתחבר…', waiting: 'ממתין להתחברות', idle: 'מושהה',
  };
  card.dataset.state = state;
  card.dataset.size = preferences.large.has(camera.layoutId) ? 'large' : 'regular';
  const status = off ? 'המצלמה כבויה' : power?.busy ? 'בודק מצב הפעלה…' : powerPending ? 'מצב ההפעלה טרם אומת'
    : camera.locating?.checkingNetwork ? 'בודק חיבור רשת…' : camera.locating ? 'בודק כתובת מצלמה…'
    : isArchived(camera) && wanted ? 'מושהה לצפייה בהקלטות'
    : groupBlocked ? engineIssue(choice) : pausedLens ? 'בחרו בעדשה זו כדי לעבור אליה' : isSuspended(camera) && wanted ? 'מושהה זמנית'
    : camera.autoplayBlocked ? 'לחצו לנגן כדי להתחיל צפייה' : camera.stalled ? 'ממתין לחידוש הווידאו…' : error || stateLabels[state];
  if (camera.status.textContent !== status) camera.status.textContent = status;
  card.toggleAttribute('data-interrupted', Boolean(camera.autoplayBlocked || camera.stalled || camera.archivePaused));
  card.toggleAttribute('data-wanted', wanted);
  const actualEngine = player ? (camera.native ? 'xiaomi' : 'go2rtc') : choice.engine;
  card.dataset.engine = actualEngine;
  camera.engineLabel.textContent = (actualEngine === 'xiaomi' ? 'Xiaomi' : 'go2rtc') + engineNotice(camera);
  const showPad = Boolean(camera.features?.move && usesNative(camera));
  if (camera.pad.hidden !== !showPad) {
    camera.pad.hidden = !showPad;
    camera.pad.querySelector('.ptz-status').textContent = '';
  }
  const disabled = !canUseNativeActions(camera) || !camera.native || !live;
  for (const direction of camera.pad.querySelectorAll('button')) direction.disabled = disabled;
  const playing = camera.catalogPending ? wanted : wanted && !camera.autoplayBlocked && !pausedLens && !groupBlocked;
  buttons.play.disabled = off || !!power?.busy || (camera.catalogPending ? !wanted : groupBlocked);
  buttons.edit.disabled = camera.catalogPending;
  buttons.fullscreen.disabled = camera.catalogPending && !player && fullscreenId !== camera.id && focusId !== camera.id;
  icon(buttons.play, playing ? 'pause' : 'play');
  label(buttons.play, playing ? 'השהה' : 'נגן', name);
  buttons.retry.hidden = camera.catalogPending || !wanted || groupBlocked || pausedLens || (!error && !(wantsNative(camera) && camera.nativeFailed));
  label(buttons.retry, wantsNative(camera) && camera.nativeFailed ? 'נסה שוב את מנוע שיאומי' : 'נסה לנגן שוב', name);
  const groupOverride = xiaomiGroups.get(camera.features?.group);
  buttons.groupEngine.hidden = !canUseNativeActions(camera) || groupOverride !== camera.id && !(groupBlocked && camera.features?.direct);
  buttons.groupEngine.textContent = groupOverride === camera.id ? 'חזור ל־go2rtc' : 'עבור ל־Xiaomi';
  const showTalk = canControl && canUseNativeActions(camera) && supportsLiveTalk() && camera.features?.talk === true;
  buttons.talk.hidden = !showTalk;
  buttons.talk.disabled = !(showTalk && camera.native && live);
  if (buttons.talk.disabled) camera.talk.stop();
  const hasSound = liveSound(camera, talkSoundId);
  icon(buttons.sound, hasSound ? 'volume' : 'mute');
  label(buttons.sound, hasSound ? 'השתק' : 'הפעל שמע', name);
  if (camera.audioBlocked && !hasSound) buttons.sound.title = 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה';
  buttons.sound.disabled = (camera.catalogPending ? !hasSound : !live) || talkSoundId !== undefined;
  buttons.sound.hidden = !live;
  buttons.sound.setAttribute('aria-pressed', String(hasSound));
  label(buttons.size, preferences.large.has(camera.layoutId) ? 'הקטן חלון' : 'הגדל חלון', name);
  icon(buttons.size, preferences.large.has(camera.layoutId) ? 'narrow' : 'widen');
  buttons.size.setAttribute('aria-pressed', String(preferences.large.has(camera.layoutId)));
  buttons.focus.hidden = actualEngine === 'xiaomi' || focusId === camera.id;
  buttons.focus.disabled = camera.catalogPending;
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
    camera.status.textContent = camera.live ? 'שידור פעיל · הקטלוג לא אומת' : 'ממתין לאימות המצלמה';
  }
  if (camera.catalogPending && !camera.live) {
    camera.engineLabel.textContent = '';
  }
}

function canUseNativeActions(camera) {
  return !camera.catalogPending && inventoryAvailable;
}

function updateToolbar() {
  const all = Array.from(devices.values());
  byId('start-all').disabled = !all.some(camera => !camera.wanted && engineChoice(camera).available);
  byId('stop-all').disabled = !cardReview?.engaged && !all.some(camera => camera.wanted);
  byId('refresh').disabled = refreshing;
  byId('reorder').disabled = !all.some(camera => !camera.catalogPending) || !!focusId;
  const index = order.indexOf(focusId);
  byId('focus-previous').disabled = index <= 0;
  byId('focus-next').disabled = index < 0 || index >= order.length - 1;
  const focused = devices.get(focusId);
  byId('retry-direct').hidden = !(focused && !focused.catalogPending && wantsNative(focused) && focused.nativeFailed);
}

function isPlaybackContextActive(camera) {
  const soloId = fullscreenId || focusId;
  return !document.hidden && (!soloId || soloId === camera.id);
}

function isDisplayed(camera) {
  return isPlaybackContextActive(camera) && (fullscreenId === camera.id || focusId === camera.id || camera.inView);
}

function canStartPlayback(camera) {
  const power = cameraPower.get(camera.features?.group);
  if (power?.busy || power?.on === false || power?.on === null ||
      !power && (camera.features?.poweredOff || camera.features?.powerPending)) return false;
  return camera.wanted && !camera.recoveryBlocked && !camera.retryTimer && !camera.locating &&
    !groupLocationInProgress(camera, [...devices.values()]) &&
    !isArchived(camera) && !isSuspended(camera) && !alternateLens(camera) && pageActive &&
    isPlaybackContextActive(camera) && engineChoice(camera).available;
}

// Native confirm() is suppressed in a cross-origin sandboxed frame. Use the
// same accessible in-page confirmation locally and through the gateway.
let powerConfirmation;
function confirmCameraPower(message) {
  const dialog = byId('camera-power-confirm');
  if (powerConfirmation || dialog.open || !pageActive) return Promise.resolve(false);
  dialog.returnValue = '';
  byId('camera-power-message').textContent = message;
  dialog.showModal();
  dialog.querySelector('[value="cancel"]').focus();
  powerConfirmation = new Promise(resolve => {
    dialog.addEventListener('close', () => {
      powerConfirmation = undefined;
      resolve(pageActive && dialog.returnValue === 'confirm');
    }, { once: true });
  });
  return powerConfirmation;
}

async function toggleCameraPower(camera) {
  const group = camera.features?.group;
  if (!canControl || !group || !canUseNativeActions(camera) || !camera.features?.power || cameraPower.get(group)?.busy) return;
  const peers = () => [...devices.values()].filter(item => item.features?.group === group);
  const paint = () => { for (const item of peers()) updateTile(item); };
  const state = cameraPower.get(group) ?? {};
  const endpoint = mount + '/api/devices/' + camera.id + '/power';
  const read = async () => (await checked(fetch(endpoint, { signal: AbortSignal.timeout(22000) }))).json();
  const ask = async (on, expected) => (await checked(fetch(endpoint, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'power' }, body: JSON.stringify({ on, expected }),
    signal: AbortSignal.timeout(26000) }))).json();
  state.busy = true;
  cameraPower.set(group, state);
  paint();
  let changing = false;
  try {
    const observed = await read();
    state.on = observed.on;
    const on = !observed.on;
    const name = camera.name;
    const prompt = on ? 'להפעיל את ' + name + '?' : 'לכבות את ' + name + '? הכיבוי יפסיק את השידור מהמצלמה.';
    if (!await confirmCameraPower(prompt) || !pageActive || devices.get(camera.id) !== camera ||
        !canUseNativeActions(camera)) return;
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
    try { state.on = (await ask(on, observed.on)).on; }
    catch (error) {
      if (error.code !== 'cameraInUse') throw error;
      await new Promise(resolve => setTimeout(resolve, 850));
      state.on = (await ask(on, observed.on)).on;
    }
  } catch (error) {
    if (changing) {
      try { state.on = (await read()).on; }
      catch { state.on = null; }
    }
    reportCatalogIssue(error.message);
  } finally {
    state.busy = false;
    paint();
    reconcile();
  }
}

function updatePlaybackTimer(camera) {
  if (!camera.player || camera.live || camera.archivePaused || camera.autoplayBlocked || !isDisplayed(camera)) {
    clearTimeout(camera.streamTimer);
    camera.streamTimer = undefined;
  } else if (!camera.streamTimer) {
    const player = camera.player;
    camera.streamTimer = setTimeout(() => {
      camera.streamTimer = undefined;
      if (isDisplayed(camera)) recoverPlayback(camera, player, camera.stalled ? 'playbackStalled' : 'initialFrameTimeout');
    }, camera.stalled ? stalledTimeout : camera.native ? directStreamTimeout : streamTimeout);
  }
}

function playbackMetrics(camera) {
  const { attempt, player } = camera;
  if (!attempt) return null;
  const video = player?.video;
  const ranges = video?.buffered;
  const edge = ranges?.length ? ranges.end(ranges.length - 1) : null;
  const quality = video?.getVideoPlaybackQuality?.();
  const now = performance.now();
  const elapsed = since => since === null ? 0 : Math.round(Math.max(0, now - since));
  const { path, queueMs, firstFrameMs, freezeCount, freezeMs, watchMs, reason, attempts } = attempt;
  return { path, queueMs, firstFrameMs, freezeCount, freezeMs: freezeMs + elapsed(attempt.stalledSince), reason, attempts,
    watchMs: watchMs + elapsed(attempt.playingSince), stalledMedia: attempt.stalledMedia,
    ...player?.metrics, bufferedWindowMs: edge === null ? null : Math.round((edge - ranges.start(0)) * 1000),
    bufferLagMs: edge === null ? null : Math.max(0, Math.round((edge - video.currentTime) * 1000)),
    decodedDimensions: video?.videoWidth && video.videoHeight ? { width: video.videoWidth, height: video.videoHeight } : null,
    droppedFrames: quality?.droppedVideoFrames ?? null };
}

function finishWatching(attempt, now) {
  if (!attempt || attempt.playingSince === null) return;
  attempt.watchMs += Math.round(Math.max(0, (now ?? performance.now()) - attempt.playingSince));
  attempt.playingSince = null;
}

function finishFreeze(attempt, now) {
  if (!attempt || attempt.stalledSince === null) return;
  attempt.freezeMs += Math.round((now ?? performance.now()) - attempt.stalledSince);
  attempt.stalledSince = null;
}

function addPlaybackTotals(totals, attempt) {
  if (!attempt) return;
  totals.watchMs += attempt.watchMs;
  totals.freezeMs += attempt.freezeMs;
  totals.freezeCount += attempt.freezeCount;
  totals.peakPendingBytes = Math.max(totals.peakPendingBytes, attempt.peakPendingBytes ?? 0);
  if (attempt.reason) totals.failures[attempt.reason] = (totals.failures[attempt.reason] ?? 0) + 1;
}

function clearPlayback(camera, preservePreview = false) {
  void camera.recording?.stop();
  if (camera.live) {
    if (!camera.wanted && camera.features?.catalogWarmup) scheduleCatalogueRefresh(3500);
  }
  camera.liveSince = undefined;
  camera.talk.stop();
  const player = camera.player;
  if (player && camera.attempt) {
    camera.lastPlayback = playbackMetrics(camera);
    addPlaybackTotals(camera.playbackTotals, camera.lastPlayback);
  }
  camera.player = null;
  camera.native = false;
  camera.sharedNative = false;
  camera.archivePaused = false;
  camera.live = false;
  camera.stalled = false;
  camera.autoplayBlocked = false;
  camera.audioBlocked = false;
  camera.frameObserver?.stop();
  camera.frameObserver = undefined;
  clearTimeout(camera.stableTimer);
  camera.stableTimer = undefined;
  updatePlaybackTimer(camera);
  if (!preservePreview) {
    camera.preview?.remove();
    camera.preview = undefined;
  }
  if (player) {
    player.ondisconnect();
    player.remove?.();
    camera.talk.playerClosed(player);
  }
  updateTile(camera);
}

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
const nativeFailureMessages = {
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

function waitForCamera(camera, message = disconnected) {
  camera.error = message;
  retryAfter(camera, Math.min(60000, 15000 * 2 ** Math.min(2, Math.max(0, camera.retries - 3))));
}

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
  const canVerifyAddress = authRejected && !mount && camera.features?.locate && canStartPlayback(camera) &&
    canVerifyRejectedAddress(camera, [...devices.values()], Date.now());
  const canLocate = !mount && canStartPlayback(camera) &&
    shouldLocateAfterTransport(camera, [...devices.values()], Date.now(), failure, camera.attempt?.firstFrameMs);
  if (camera.native) {
    const retries = camera.nativeRetries ?? 0;
    const action = recoverNative(failure, retries);
    clearPlayback(camera, true);
    camera.authAddressBlocked = authRejected;
    const message = nativeFailureMessages[failure];
    if (action === 'retry') {
      camera.nativeRetries = retries + 1;
      if (canLocate && camera.features?.locate) void locateCamera(camera, true);
      else {
        if (message) camera.error = message;
        retryAfter(camera, nativeBusy(failure) ? 2000 : 750 * 2 ** retries + Math.floor(Math.random() * 250));
      }
    } else if (action === 'backoff') {
      camera.nativeRetries = Math.min(7, retries + 1);
      camera.error = nativeBusy(failure) ? 'ממתין לשחרור המצלמה. המערכת תנסה שוב.'
        : message ?? disconnected;
      retryAfter(camera, Math.min(60000, 1500 * 2 ** camera.nativeRetries) + Math.floor(Math.random() * 1000));
    } else {
      camera.nativeFailed = true;
      camera.recoveryBlocked = true;
      camera.error = nativeBusy(failure) ? 'המצלמה בשימוש בחיבור אחר. אפשר לנסות שוב לאחר שחרור החיבור.'
        : message ?? 'החיבור הישיר נכשל. אפשר לנסות שוב.';
      if (canVerifyAddress) void locateCamera(camera, false, true);
    }
    updateTile(camera);
    reconcile();
    return;
  }
  if (failure === 'engineAuthorization') {
    clearPlayback(camera, true);
    camera.recoveryBlocked = true;
    camera.error = 'go2rtc דורש אימות חשבון Xiaomi. אפשר לבחור Xiaomi בהגדרות.';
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
    void locateCamera(camera, checkNetwork);
    return;
  } else waitForCamera(camera, checkNetwork ? camera.networkWarning || transportError :
    failure === 'mediaBuffer' ? 'הנגן לא הצליח להמשיך לעבד את הווידאו. הצפייה תחודש אוטומטית.' : undefined);
  clearPlayback(camera, true);
  reconcile();
}

async function locateCamera(camera, checkNetwork, authRejected = false) {
  const controller = camera.locating = new AbortController();
  reserveAddressLookup(camera, [...devices.values()], Date.now() + 120000);
  controller.checkingNetwork = checkNetwork;
  updateTile(camera);
  let settingsError;
  let message = checkNetwork ? transportError : disconnected;
  let changed = false;
  let addressChanged = false;
  try {
    if (checkNetwork) {
      const issue = await fetch(mount + '/api/cameras/' + camera.id + '/live-network', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]),
      }).then(response => response.ok ? response.json() : null).then(report => report?.issue, () => undefined);
      if (controller.signal.aborted) return;
      camera.networkWarning = issue === 'publicCameraNetwork' ? publicNetwork : undefined;
      if (camera.networkWarning) {
        // Keep the shared discovery cooldown even if the network check failed.
        message = camera.networkWarning;
        return;
      }
      if (!camera.features?.locate) return;
      controller.checkingNetwork = false;
      updateTile(camera);
    }
    const response = await checked(fetch(mount + '/api/devices/' + camera.id + '/locate', {
      method: 'POST', headers: { 'X-Camera-Action': 'locate' },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]),
    }));
    const result = await response.json();
    ({ changed, addressChanged } = result);
    if (result.status === 'deferred' && Number.isFinite(result.retryInMs)) {
      reserveAddressLookup(camera, [...devices.values()], Date.now() + result.retryInMs);
    }
  } catch (failure) {
    if (['profileSignIn', 'addressSettingsInvalid', 'addressSettingsUnreadable'].includes(failure.code)) settingsError = failure.message;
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
    modulePromise = import('/engine/video-rtc.js?load=' + moduleAttempt).then(({ VideoRTC }) => {
      customElements.define('camera-stream', VideoRTC);
    }).catch(error => {
      moduleAttempt++;
      modulePromise = undefined;
      throw error;
    });
  }
  return modulePromise;
}

function handoffRequired(camera) {
  return canUseNativeActions(camera) && camera.features?.move && engineChoice(camera, false).engine === 'go2rtc';
}

async function controlTicket(camera, signal, release) {
  const response = await checked(fetch(mount + '/api/devices/' + camera.id + '/control', {
    method: 'POST', headers: { 'X-Camera-Action': 'control', 'Content-Type': 'application/json' },
    body: JSON.stringify({ tab: liveTab, owner: camera.owner, ...(release && { release }) }),
    signal, keepalive: Boolean(release),
  }));
  return (await response.json()).ticket;
}

async function releaseControl(camera, ticket = camera?.controlTicket, confirm = false) {
  if (!ticket) return;
  try {
    await controlTicket(camera, AbortSignal.timeout(2500), ticket);
    if (camera.controlTicket === ticket) camera.controlTicket = undefined;
  } catch (error) {
    if (confirm) throw error;
    if (camera.controlTicket === ticket) camera.controlTicket = undefined;
  }
}

async function requestFocus(id) {
  focusRequest?.abort();
  const camera = devices.get(id);
  if (camera?.catalogPending) return;
  if (!camera || !handoffRequired(camera) || (camera.native && camera.live)) {
    setFocus(id);
    return;
  }
  const controller = focusRequest = new AbortController();
  try {
    const ticket = await controlTicket(camera, AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]));
    if (controller.signal.aborted || !pageActive || devices.get(id) !== camera || !canUseNativeActions(camera)) {
      releaseControl(camera, ticket);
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
      const controller = camera.controlOpening = new AbortController();
      try { ticket = await controlTicket(camera, AbortSignal.any([controller.signal, AbortSignal.timeout(7500)])); }
      catch {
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
    if (devices.get(camera.id) !== camera || !canStartPlayback(camera) || native !== usesNative(camera) ||
        dual !== (native && usesShared(camera))) {
      releaseControl(camera, ticket);
      return;
    }
    camera.controlTicket = undefined;
    const startedAt = performance.now();
    const path = native ? 'xiaomi-mse' : Mse ? 'go2rtc-mse' : 'go2rtc-webrtc';
    const previous = camera.attempt;
    const totals = camera.playbackTotals ??= { watchMs: 0, freezeMs: 0, freezeCount: 0, peakPendingBytes: 0, engineChanges: 0, failures: {} };
    if (previous && previous.path.startsWith('xiaomi') !== native) totals.engineChanges++;
    const attempt = camera.attempt = { path,
      queueMs: queuedAt === undefined ? null : Math.round(startedAt - queuedAt),
      attempts: (previous?.attempts ?? 0) + 1, firstFrameMs: null, freezeCount: 0, freezeMs: 0, stalledSince: null,
      watchMs: 0, playingSince: null, stalledMedia: null, reason: null };
    const quality = native ? requestedLiveQuality(camera) : undefined;
    attempt.quality = quality;
    const url = mount + '/stream?id=' + camera.id + '&tab=' + liveTab + (native
      ? '&engine=xiaomi&view=' + camera.owner + (ticket ? '&control=' + ticket : '') + (dual ? '&dual=1' : '') +
        (quality ? '&quality=' + quality : '')
      : canControl && Mse && camera.features?.go2rtcRecording ? '&view=' + camera.owner : '');
    const recover = failure => recoverPlayback(camera, player, failure);
    const player = camera.player = Mse
      ? createMsePlayer(Mse, camera.layer, url, () => isDisplayed(camera), recover, native, liveSound(camera, talkSoundId))
      : document.createElement('camera-stream');
    camera.native = native;
    camera.sharedNative = dual;
    camera.desiredNative = native;
    if (!Mse) {
      player.mode = 'webrtc';
      player.pcConfig.iceServers = [];
      player.visibilityCheck = false;
      player.DISCONNECT_TIMEOUT = 0;
      player.resume = () => { if (player.video.paused) player.play(); };
      camera.layer.append(player);
      player.video.controls = false;
      player.video.muted = !liveSound(camera, talkSoundId);
      player.src = url;
    }
    const { video } = player;
    video.addEventListener('resize', () => { if (camera.player === player) updateQuality(camera); });
    video.setAttribute('aria-label', camera.name);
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
        camera.stableTimer = setTimeout(() => {
          camera.stableTimer = undefined;
          camera.retries = 0;
          camera.nativeRetries = 0;
        }, camera.native ? nativeStablePlaybackMs : 8000);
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
    camera.frameObserver = observeLiveFrames(video,
      () => camera.player === player && !camera.archivePaused && isDisplayed(camera), whenPlaying, whenStalled);
    video.addEventListener('homehub-auto-muted', () => {
      if (camera.player !== player || !liveSound(camera, talkSoundId)) return;
      camera.audioBlocked = true;
      if (talkSoundId === camera.id) camera.talk.stop('הדפדפן חסם את שמע המצלמה');
      updateTile(camera);
    });
    video.addEventListener('homehub-play-blocked', () => {
      if (camera.player !== player) return;
      camera.autoplayBlocked = true;
      updatePlaybackTimer(camera);
      updateTile(camera);
    });
    video.addEventListener('error', () => recover(video.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED ? 'format' :
      video.error?.code === MediaError.MEDIA_ERR_DECODE ? 'decodeError' : undefined));
    updateTile(camera);
  } catch {
    if (canStartPlayback(camera)) recoverPlayback(camera, camera.player);
  } finally {
    camera.mounting = false;
    reconcile();
  }
}

function reconcile() {
  let queued;
  for (const camera of devices.values()) {
    if (camera.player && (!camera.wanted || !pageActive || (!camera.catalogPending && alternateLens(camera)))) {
      clearPlayback(camera);
      updateTile(camera);
    }
    else {
      const displayed = isDisplayed(camera) && !camera.archivePaused;
      if (!displayed) {
        finishFreeze(camera.attempt);
        finishWatching(camera.attempt);
      }
      else if (!camera.displayed) {
        if (camera.stalled && camera.attempt) camera.attempt.stalledSince = performance.now();
        if (camera.live) {
          camera.live = false;
          camera.frameObserver?.verify();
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

  queueTimer = setTimeout(() => {
    queueTimer = undefined;
    const eligible = order.map(id => devices.get(id)).filter(item =>
      canStartPlayback(item) && !item.player && !item.mounting);
    const camera = eligible.find(isDisplayed) ?? eligible[0];
    if (camera) {
      lastStreamStart = performance.now();
      void mountPlayback(camera);
    }
    reconcile();
  }, Math.max(0, streamStartInterval - (performance.now() - lastStreamStart)));
}

function setWanted(camera, wanted, retry = false) {
  if (wanted && camera.catalogPending) return;
  if (wanted && catalogueWarmup && !catalogueWarmup.viaLive &&
      (catalogueWarmup.camera === camera || samePhysical(catalogueWarmup.camera, camera))) catalogueWarmup.controller.abort();
  if (!wanted && allStreams?.remaining.has(camera.id)) allStreams.cancelled = true;
  if (!wanted) { camera.controlOpening?.abort(); releaseControl(camera); }
  if (wanted !== camera.wanted || retry) {
    camera.locating?.abort();
    camera.locating = undefined;
    clearTimeout(camera.retryTimer);
    camera.retryTimer = undefined;
    camera.retries = 0;
    camera.nativeRetries = 0;
    camera.nativeFailed = false;
    camera.authAddressBlocked = false;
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

function setFocus(id) {
  const target = devices.get(id);
  if (target?.catalogPending) return;
  reorder.cancel();
  const previous = focusId;
  const leaving = devices.get(previous);
  if (previous !== id) {
    releaseControl(leaving);
    leaving?.controlOpening?.abort();
  }
  if (previous !== id && leaving?.focusAutoplay) {
    leaving.focusAutoplay = false;
    setWanted(leaving, false);
  }
  focusId = id;
  if (id) {
    const camera = devices.get(id);
    if (!camera.wanted) camera.focusAutoplay = true;
    setWanted(camera, true, previous !== id && (camera.nativeFailed || camera.recoveryBlocked));
  }
  byId('focus-bar').hidden = !id;
  byId('reorder-hint').hidden = !editing || !!id;
  grid.classList.toggle('is-focused', !!id);
  for (const camera of devices.values()) camera.card.hidden = Boolean(id && camera.id !== id);
  if (id && cardReview && cardReview.camera.id !== id) closeCardReview();
  syncCardReviewFullscreen();
  syncPresentation();
  if (id) {
    byId('leave-focus').focus({ preventScroll: true });
    grid.scrollIntoView({ block: 'nearest' });
  } else if (previous && devices.has(previous)) {
    const camera = devices.get(previous);
    (camera.buttons.focus.hidden ? camera.buttons.fullscreen : camera.buttons.focus).focus({ preventScroll: true });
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
      camera.retries = 0;
      camera.nativeRetries = 0;
      camera.error = undefined;
    }
    if (!camera.player || (choice.reason !== 'groupGo2rtc' && camera.native === desired &&
        camera.sharedNative === (desired && usesShared(camera)))) continue;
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

function openCardReview(camera, fullscreen, { passive = false } = {}) {
  if (!pageActive || !camera?.features?.recordings || !canUseNativeActions(camera) || archive.active) return;
  if (cardReview?.camera !== camera) {
    if (passive && cardReview?.engaged) return;
    closeCardReview();
    cardReview = camera.review ??= bindCardReview(camera);
    cardReview.open(fullscreen);
  } else cardReview.setFullscreen(fullscreen);
  return cardReview;
}

function syncCardReviewFullscreen() {
  const camera = devices.get(fullscreenId);
  if (camera) openCardReview(camera, true);
  else cardReview?.setFullscreen(false);
}

function bindCardReview(camera) {
  const fragment = byId('camera-archive-template').content.cloneNode(true);
  const surface = fragment.querySelector('.archive-screen');
  const dock = fragment.querySelector('.archive-overlay');
  const current = dock.querySelector('.camera-archive-mode');
  const browse = dock.querySelector('.camera-archive-browse');
  const load = dock.querySelector('.camera-archive-load');
  const live = dock.querySelector('.camera-archive-return');
  const catalogInfo = dock.querySelector('.camera-archive-catalog-info');
  const calendar = dock.querySelector('.camera-archive-calendar');
  const day = calendar.querySelector('input');
  const liveClock = dock.querySelector('.camera-archive-live-clock');
  const information = dock.querySelector('.camera-archive-information');
  camera.layer.parentElement.append(surface, fragment.querySelector('.archive-time-preview'));
  camera.card.append(dock);
  dock.hidden = true;
  const checkedAt = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
  let ownerGroup, opened = false, phase = 'live', catalog, selectedDay, clockTimer, cacheTimer, cacheOperation;
  let today;
  const controller = archiveController(camera.card, {
    active: false,
    externalFullscreen: true,
    async beforeRead(signal, purpose) {
      setPhase(purpose === 'catalog' ? 'catalog' : 'opening');
      if (ownerGroup !== undefined) return;
      const group = camera.features?.group;
      if (!group) throw new Error('פרטי החיבור למצלמה אינם זמינים.');
      camera.quality.close();
      camera.card.classList.add('archive-handoff');
      const siblings = [...devices.values()].filter(item => samePhysical(camera, item));
      const stopped = await Promise.all(siblings.map(item => item.talk.stopAndConfirm()));
      signal.throwIfAborted();
      if (!stopped.every(Boolean)) throw new Error('לא התקבל אישור לסיום הדיבור. נסו שוב.');
      focusRequest?.abort();
      await Promise.all(siblings.map(item => {
        item.cancelMove();
        item.controlOpening?.abort();
        return releaseControl(item, item.controlTicket, true);
      }));
      signal.throwIfAborted();
      if (camera.features?.group !== group) throw new Error('החיבור למצלמה השתנה. נסו שוב.');
      controller.sound = { enabled: camera.soundEnabled, volume: camera.archiveVolume ?? preferences.volume / 100 };
      ownerGroup = group;
      archiveGroup = ownerGroup;
      claimArchive(ownerGroup);
      camera.card.classList.add('archive-selected');
      syncCameraSessions();
    },
    onCatalog(data) {
      catalog = data;
      day.value = data.date ?? '';
      updateControls();
    },
    onFrame() {
      surface.hidden = false;
      setPhase('archive');
    },
    onReadOutcome(outcome) {
      if (outcome === 'catalog' || outcome === 'catalog-error' || ownerGroup === undefined) {
        controller.release();
        restoreLive();
        return;
      }
      surface.hidden = false;
      setPhase('archive');
      controller.presentation.revealTimeline();
    },
  });

  function updateControls() {
    const working = catalogueWarmup?.camera === camera || catalog?.refreshing;
    const ready = Boolean(catalog && catalog.catalogStatus !== 'miss');
    dock.toggleAttribute('data-catalog-ready', ready);
    dock.toggleAttribute('data-catalog-working', Boolean(working || phase === 'catalog'));
    live.hidden = phase === 'live';
    calendar.hidden = phase !== 'live';
    if (calendar.hidden) calendar.open = false;
    load.hidden = phase !== 'catalog' && phase !== 'live';
    load.disabled = phase === 'catalog' || Boolean(working);
    const loadLabel = load.disabled ? 'טוען הקלטות…' : ready ? 'רענן הקלטות' : 'טען הקלטות';
    load.querySelector('span').textContent = loadLabel;
    load.title = loadLabel;
    load.setAttribute('aria-label', loadLabel);
    browse.hidden = phase !== 'live' || controller.presentation.fullscreen;
    const stamp = catalog?.checkedAt && new Date(catalog.checkedAt);
    const age = stamp && Number.isFinite(stamp.getTime()) ? 'נבדק ' + checkedAt.format(stamp) : '';
    const label = { stale: 'רשימה שמורה', partial: 'רשימה חלקית' }[catalog?.catalogStatus];
    const activity = working ? 'טוען רשימת הקלטות ברקע…' : catalog?.lastRefresh === 'partial' && label !== 'רשימה חלקית'
      ? 'העדכון האחרון היה חלקי' : '';
    catalogInfo.textContent = [activity, label, age].filter(Boolean).join(' · ');
  }

  function setPhase(value) {
    phase = value;
    updateControls();
    updateLive();
    updateToolbar();
  }

  async function cache(date, quiet = false) {
    clearTimeout(cacheTimer);
    if (!opened || phase !== 'live' || (quiet && document.hidden)) return;
    const request = cacheOperation = controller.readCached({ date, quiet });
    const result = await request;
    if (cacheOperation !== request) return;
    cacheOperation = undefined;
    if (opened && phase === 'live') {
      scheduleCache(result?.refreshing ? 3000 : result?.catalogStatus === 'complete' ? 60000 : 120000);
      if (controller.presentation.timelineVisible && result?.catalogStatus === 'miss') scheduleCatalogueRefresh(350);
    }
  }

  function scheduleCache(delay = 60000) {
    clearTimeout(cacheTimer);
    if (opened && phase === 'live') cacheTimer = setTimeout(() => void cache(selectedDay, true), delay);
  }

  function restoreLive() {
    surface.hidden = true;
    camera.card.classList.remove('archive-selected', 'archive-handoff');
    const releasedGroup = ownerGroup;
    ownerGroup = undefined;
    if (releasedGroup !== undefined && archiveGroup === releasedGroup) {
      const sound = controller.sound;
      camera.archiveVolume = sound.volume;
      camera.soundEnabled = sound.enabled;
      camera.audioBlocked = false;
      archiveGroup = undefined;
      claimArchive(undefined);
      if (pageActive) syncCameraSessions();
    }
    setPhase('live');
    scheduleCache();
  }

  function returnLive(prefetch) {
    controller.stop({ keepCatalog: prefetch });
    restoreLive();
    if (prefetch && (!catalog || catalog.catalogStatus !== 'complete')) void cache(selectedDay, true);
  }

  function updateClock() {
    liveClock.hidden = phase !== 'live' || !camera.live;
    if (phase !== 'live' || !opened) return;
    const instant = Math.floor(Date.now() / 1000);
    controller.setLiveEventTime(instant);
    if (liveClock.hidden) return;
    const now = localParts(instant);
    liveClock.textContent = now.time;
    if (today && today !== now.date && !selectedDay && catalog?.date === today) void cache(now.date, true);
    today = now.date;
  }

  function updateLive() {
    updateClock();
    const text = phase === 'archive' ? 'הקלטות'
      : phase === 'catalog' ? 'טוען הקלטות מהכרטיס…'
        : phase === 'opening' ? 'פותח הקלטה…'
          : camera.live ? 'חי' : camera.wanted ? 'מתחבר לשידור חי…' : 'השידור מושהה';
    if (current.textContent !== text) current.textContent = text;
    current.title = text;
  }

  function loadRecordings() {
    if (!opened || phase !== 'live') return;
    clearTimeout(cacheTimer);
    void controller.load({ refresh: true, date: catalog?.catalogStatus === 'miss' && !selectedDay ? undefined : catalog?.date ?? selectedDay });
  }
  day.addEventListener('change', () => {
    selectedDay = day.value || undefined;
    const summary = information.querySelector('summary');
    summary.focus({ preventScroll: true });
    calendar.open = false;
    information.open = false;
    void cache(selectedDay);
  });
  load.addEventListener('click', loadRecordings);
  live.addEventListener('click', () => returnLive(true));
  browse.addEventListener('click', () => {
    closeCardReview();
    void archive.open(camera, () => canUseNativeActions(camera) && devices.get(camera.id) === camera);
  });

  function setFullscreen(full) {
    controller.presentation.setFullscreen(full);
    updateControls();
  }

  return {
    camera, get claimed() { return ownerGroup !== undefined; }, get engaged() { return phase !== 'live'; }, updateLive, setFullscreen,
    setDefaultAudio(enabled) { controller.sound = { ...controller.sound, enabled }; },
    get timelineVisible() { return controller.presentation.timelineVisible; },
    revealTimeline: controller.presentation.revealTimeline,
    toggleTimeline: controller.presentation.toggleTimeline,
    backgroundChanged(readCache = false) {
      if (!opened || phase !== 'live') return;
      updateControls();
      if (readCache) void cache(selectedDay, true);
    },
    checkCache() {
      if (!cacheOperation && Date.now() - (Date.parse(catalog?.checkedAt) || 0) >= 60000) void cache(selectedDay, true);
    },
    open(full) {
      opened = true;
      dock.hidden = false;
      controller.setCamera(camera);
      setFullscreen(full);
      controller.presentation.open();
      setPhase('live');
      clockTimer = setInterval(updateClock, 1000);
      void cache();
    },
    dispose() {
      // The reusable close path has already stopped active review before removal.
      controller.destroy();
    },
    close() {
      opened = false;
      cacheOperation = selectedDay = catalog = today = undefined;
      clearTimeout(cacheTimer);
      clearInterval(clockTimer);
      returnLive(false);
      controller.presentation.close();
      calendar.open = false;
      dock.hidden = true;
    },
  };
}

function toggleFullscreen(camera) {
  reorder.cancel();
  if (camera.catalogPending && !camera.player && !camera.fullscreen.active) return;
  void camera.fullscreen.toggle();
}

const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const camera = devices.get(entry.target.dataset.id);
    if (camera) camera.inView = entry.isIntersecting;
  }
  reconcile();
  scheduleCatalogueRefresh(4000);
}, { threshold: 0.01 });

function setPresentation(camera, { alias = '', room = '' }) {
  camera.alias = alias;
  camera.room = room;
  camera.name = alias || camera.sourceName;
  camera.card.setAttribute('aria-label', camera.name);
  camera.card.dataset.room = room;
  camera.buttons.edit.textContent = camera.name;
  label(camera.buttons.edit, 'עריכת שם וחדר', camera.name);
  label(camera.buttons.previous, 'הזז לפני המצלמה הקודמת', camera.name);
  label(camera.buttons.next, 'הזז אחרי המצלמה הבאה', camera.name);
  updateTile(camera);
}

function editPresentation(camera) {
  if (camera.catalogPending) return;
  editedCamera = camera;
  const rooms = [...new Set([...devices.values()].map(item => item.room).filter(Boolean))];
  byId('camera-rooms').replaceChildren(...rooms.map(room => new Option(room)));
  const alias = byId('camera-alias');
  alias.value = camera.alias;
  alias.placeholder = camera.sourceName;
  byId('camera-room').value = camera.room;
  byId('camera-edit-status').textContent = '';
  cameraEdit.showModal();
}

byId('cancel-camera-edit').onclick = () => cameraEdit.close();
byId('camera-edit-form').addEventListener('submit', async event => {
  event.preventDefault();
  const camera = editedCamera;
  const save = event.currentTarget.querySelector('[type="submit"]');
  const status = byId('camera-edit-status');
  if (!camera || camera.catalogPending || devices.get(camera.id) !== camera) {
    status.textContent = 'לא ניתן לשמור עד לאימות המצלמה.';
    return;
  }
  save.disabled = true;
  status.textContent = '';
  try {
    const response = await checked(fetch(mount + '/api/cameras/' + camera.id + '/presentation', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'presentation' },
      body: JSON.stringify({ alias: byId('camera-alias').value.trim(), room: byId('camera-room').value.trim() }),
      signal: AbortSignal.timeout(5000),
    }));
    setPresentation(camera, await response.json());
    renderOrder();
    if (camera === editedCamera) cameraEdit.close();
  } catch (error) {
    if (camera === editedCamera) status.textContent = error.code === 'presentationInvalid'
      ? 'הגדרות המצלמה פגומות. הקובץ המקורי נשמר.' : 'השמירה נכשלה. נסו שוב.';
  } finally { save.disabled = false; }
});

function buildCard(id, name, layoutId, presentation) {
  const card = template.content.firstElementChild.cloneNode(true);
  const camera = {
    id, layoutId, sourceName: name.replaceAll('_', ' '), card, wanted: preferences.resumeSelection && preferences.selected.has(layoutId),
    live: false, inView: false, player: null, retries: 0, soundEnabled: preferences.audioByDefault,
    owner: crypto.randomUUID(), desiredNative: false,
    pad: card.querySelector('.ptz-controls'),
    layer: card.querySelector('.video-layer'),
    timeline: card.querySelector('.archive-timeline-trigger'),
    status: card.querySelector('.status-text'),
    engineLabel: card.querySelector('.engine-label'),
    controlsLifetime: new AbortController(),
    buttons: Object.fromEntries(Array.from(card.querySelectorAll('[data-action]'), button => [button.dataset.action, button])),
  };
  card.dataset.id = id;
  camera.quality = bindLiveQuality(card.querySelector('.tile-quality'), {
    initial: liveQualityPreference.valueFor(layoutId), signal: camera.controlsLifetime.signal,
    change(value) {
      liveQualityPreference.setCamera(camera.layoutId, value);
      updateQuality(camera);
      void applyLiveQuality(camera, true);
    },
  });
  camera.talk = bindLiveTalk(camera, card.querySelector('.talk-status'), listening => {
    if (listening) {
      if (talkSoundId !== id) devices.get(talkSoundId)?.talk.stop();
      talkSoundId = id;
      camera.audioBlocked = false;
    } else if (talkSoundId === id) talkSoundId = undefined;
    for (const tile of devices.values()) updateTile(tile);
  }, () => {
    if (!canUseNativeActions(camera) || !camera.native || !camera.player || !camera.wanted) return;
    clearPlayback(camera, true);
    setWanted(camera, true, true);
    reconcile();
  }, () => canControl && canUseNativeActions(camera), talkCoordinator, {
    consume() {
      const select = byId('talk-probe-mode');
      const mode = select.value;
      select.value = 'off';
      discardTalkProbe();
      return mode === '20' ? 20 : mode === '40' ? 40 : undefined;
    },
    received: receiveTalkProbe,
  }, mount);
  setPresentation(camera, presentation);
  const { buttons } = camera;
  const timeline = camera.timeline;
  timeline.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse') return;
    if (cardReview?.camera !== camera) openCardReview(camera, camera.fullscreen.active, { passive: true })?.revealTimeline();
    if (cardReview?.camera === camera) scheduleCatalogueRefresh(400);
  });
  timeline.addEventListener('click', () => {
    openCardReview(camera, camera.fullscreen.active)?.toggleTimeline();
    scheduleCatalogueRefresh(400);
  });
  camera.recording = bindLiveRecording(camera, liveTab, {
    mount,
    source: () => canControl && pageActive && camera.live && !camera.archivePaused && camera.player?.recordingSource || undefined,
    includeAudio: () => byId('record-source-audio')?.checked ?? true,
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
    if (!pageActive) return;
    if (active && !camera.wanted && !camera.review?.engaged) setWanted(camera, true);
    syncCardReviewFullscreen();
    syncPresentation();
  });
  buttons.edit.addEventListener('click', () => editPresentation(camera));
  buttons.retry.addEventListener('click', () => {
    if (camera.catalogPending) return;
    setWanted(camera, true, true);
    syncPresentation();
  });
  buttons.groupEngine.addEventListener('click', () => {
    if (!canUseNativeActions(camera)) return;
    const group = camera.features.group;
    if (xiaomiGroups.has(group)) xiaomiGroups.delete(group);
    else {
      xiaomiGroups.set(group, camera.id);
      selectedLenses.set(group, camera.id);
      setWanted(camera, true, true);
    }
    syncPresentation();
  });
  buttons.play.addEventListener('click', event => {
    if (event.detail > 1) return;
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
    if (camera.features?.group && usesNative(camera) && !usesShared(camera)) selectedLenses.set(camera.features.group, camera.id);
    setWanted(camera, play, play);
    for (const other of devices.values()) if (samePhysical(camera, other)) updateTile(other);
    if (preferences.resumeSelection) savePreferences();
    reconcile();
  });
  const screen = camera.layer.parentElement;
  camera.zoom = attachZoom(screen, camera.layer, () => camera.zoomEnabled && camera.live);
  bindPlaybackActivity(screen, { signal: camera.controlsLifetime.signal });
  screen.addEventListener('dblclick', event => {
    if (event.target.closest('button, .ptz-controls, .tile-quality, .archive-overlay')) return;
    event.preventDefault();
    void toggleFullscreen(camera);
  });
  buttons.sound.addEventListener('click', () => {
    if (talkSoundId !== undefined || (camera.catalogPending && !liveSound(camera, talkSoundId))) return;
    camera.soundEnabled = !liveSound(camera, talkSoundId);
    camera.audioBlocked = false;
    updateTile(camera);
    if (camera.soundEnabled) camera.player?.resume();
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
  buttons.power.addEventListener('click', () => void toggleCameraPower(camera));
  camera.cancelMove = bindMove(camera, () => canUseNativeActions(camera));
  buttons.previous.addEventListener('click', () => moveCamera(id, order[order.indexOf(id) - 1]));
  buttons.next.addEventListener('click', () => moveCamera(id, order[order.indexOf(id) + 1]));
  updateTile(camera);
  observer.observe(card);
  return camera;
}

const cameraLayout = bindCameraLayout(grid, () => {
  const byLayout = new Map([...devices.values()].map(camera => [camera.layoutId, camera.card]));
  return [...preferences.large].map(id => byLayout.get(id));
});
const roomHeadings = new Map();
const groupRooms = byId('group-rooms');
groupRooms.checked = preferences.groupRooms;
const reorder = bindCameraReorder(grid, {
  enabled: () => pageActive && !focusId && !fullscreenId && order.length > 1,
  commit(ids, id, grouped) {
    if (!grouped || editing) preferences.groupRooms = groupRooms.checked = false;
    commitOrder(ids, id);
  },
});

function renderOrder() {
  reorder.cancel();
  paintOrder(order);
}

function paintOrder(ids, groupRooms = preferences.groupRooms && !editing) {
  const rooms = new Map();
  groupRooms &&= ids.some(id => devices.get(id).room);
  const rows = [];
  ids.forEach((id, index) => {
    const camera = devices.get(id);
    camera.card.hidden = Boolean(focusId && id !== focusId);
    if (groupRooms) {
      if (!rooms.has(camera.room)) rooms.set(camera.room, []);
      rooms.get(camera.room).push(camera.card);
    } else rows.push(camera.card);
    camera.buttons.previous.disabled = index === 0 || camera.catalogPending;
    camera.buttons.next.disabled = index === ids.length - 1 || camera.catalogPending;
  });
  for (const [room, heading] of roomHeadings) {
    if (!rooms.has(room)) {
      heading.remove();
      roomHeadings.delete(room);
    }
  }
  for (const [room, cards] of rooms) {
    let heading = roomHeadings.get(room);
    if (!heading) {
      heading = document.createElement('h2');
      heading.className = 'camera-room-heading';
      heading.dir = 'auto';
      heading.textContent = room || 'ללא חדר';
      roomHeadings.set(room, heading);
    }
    rows.push(heading, ...cards);
  }
  rows.forEach((card, index) => {
    const reference = grid.children[index] || null;
    if (card !== reference) {
      if (card.parentElement === grid && typeof grid.moveBefore === 'function') {
        grid.moveBefore(card, reference);
      } else {
        grid.insertBefore(card, reference);
      }
    }
  });
  cameraLayout.update();
}

function renderShortcutSettings() {
  const panel = byId('home-shortcut-settings');
  if (!panel) return;
  panel.hidden = !localShortcutSettings();
  if (panel.hidden) return;
  const selected = readShortcuts();
  const choices = byId('home-shortcut-choices');
  const count = byId('home-shortcut-count');
  if (count) count.textContent = `${selected.length}/${shortcutLimit}`;
  const rows = [...devices.values()].filter(camera => validShortcutId(camera.layoutId));
  const signature = JSON.stringify([rows.map(camera => [camera.layoutId, camera.name]), selected]);
  if (choices.dataset.signature === signature) return;
  choices.dataset.signature = signature;
  choices.replaceChildren();
  for (const camera of rows) {
    const label = document.createElement('label');
    label.className = 'shortcut-choice';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = selected.includes(camera.layoutId);
    const name = document.createElement('bdi');
    name.textContent = camera.name;
    input.addEventListener('change', () => {
      const ok = setShortcut(location.port, camera.layoutId, input.checked);
      byId('home-shortcut-error').hidden = ok;
      const updated = readShortcuts();
      input.checked = updated.includes(camera.layoutId);
      if (count) count.textContent = `${updated.length}/${shortcutLimit}`;
      choices.dataset.signature = '';
    });
    const mark = document.createElement('span');
    mark.className = 'shortcut-choice-mark';
    mark.setAttribute('aria-hidden', 'true');
    label.append(input, name, mark);
    choices.append(label);
  }
}
window.addEventListener('focus', renderShortcutSettings);
window.addEventListener('pageshow', renderShortcutSettings);
function applyCatalogRows(cameras, sources, preview = false) {
  if (shortcut) cameras = cameras.filter(camera => (camera.layoutId ?? camera.id) === shortcut);
  reorder.cancel();
  const previousOrder = order.length ? order.map(id => devices.get(id).layoutId) : preferences.order;
  const available = new Set(cameras.map(camera => camera.id));
  const uncertain = source => sources?.[source] === 'stale' || sources?.[source] === 'unavailable';
  for (const [id, camera] of devices) {
    if (available.has(id)) continue;
    if (camera.membership?.some(uncertain)) {
      setCatalogPending(camera, true);
      continue;
    }
    observer.unobserve(camera.card);
    camera.locating?.abort();
    camera.controlOpening?.abort();
    camera.cancelMove();
    void releaseControl(camera);
    archive.closeCamera(camera);
    if (editedCamera === camera && cameraEdit.open) cameraEdit.close();
    clearTimeout(camera.retryTimer);
    clearPlayback(camera);
    if (cardReview?.camera === camera) closeCardReview();
    void camera.fullscreen.close(false);
    camera.review?.dispose();
    camera.controlsLifetime.abort();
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
      if (cardReview?.camera === camera && (!features?.recordings || camera.features?.group !== features.group)) closeCardReview();
      camera.features = features;
      if (features?.power && !cameraPower.get(features.group)?.busy) {
        if (features.powerPending) cameraPower.set(features.group, { on: null });
        else if (typeof features.poweredOff === 'boolean') cameraPower.set(features.group, { on: !features.poweredOff });
        else cameraPower.delete(features.group);
      }
    }
    setCatalogPending(camera, preview || Boolean(membership?.length && membership.every(uncertain)));
  }
  const ids = [...available, ...[...devices.keys()].filter(id => !available.has(id))];
  const byLayout = new Map(ids.map(id => [devices.get(id).layoutId, id]));
  const ordered = previousOrder.map(key => byLayout.get(key) ?? key).filter(id => devices.has(id));
  order = Array.from(new Set([...ordered, ...ids]));
  renderOrder();
  renderShortcutSettings();
  byId('empty').hidden = !!order.length;
}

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

function moveCamera(id, targetId) {
  if (!devices.has(id) || !devices.has(targetId) || id === targetId) return;
  const next = order.filter(other => other !== id);
  const destination = order.indexOf(targetId);
  next.splice(destination, 0, id);
  preferences.groupRooms = groupRooms.checked = false;
  commitOrder(next, id);
}

function commitOrder(ids, id) {
  const activeControl = document.activeElement;
  order = ids;
  // An explicit reorder establishes a new placement priority. Subsequent size
  // changes append to it, so growing another tile preserves existing large tiles.
  const large = preferences.large;
  preferences.large = new Set([...ids.map(id => devices.get(id).layoutId).filter(id => large.has(id)), ...large]);
  savePreferences();
  renderOrder();
  if (activeControl instanceof HTMLButtonElement && activeControl.disabled) {
    const { previous, next } = devices.get(id).buttons;
    (activeControl === previous ? next : previous).focus();
  }
  byId('layout-announcement').textContent = devices.get(id).name + ' · מיקום ' + (order.indexOf(id) + 1);
}

function reportCatalogIssue(message) {
  if (message === catalogIssue) return;
  catalogIssue = message;
  if (!message) return;
  const stack = byId('catalog-status');
  if (Array.from(stack.querySelectorAll('.toast-copy')).some(item => item.textContent === message)) return;
  if (stack.childElementCount >= 4) stack.firstElementChild.remove();
  const notice = byId('catalog-notice-template').content.firstElementChild.cloneNode(true);
  notice.querySelector('button').addEventListener('click', () => notice.remove());
  stack.append(notice);
  notice.querySelector('.toast-copy').textContent = message;
}

async function refreshCatalog() {
  if (refreshing) return;
  clearTimeout(catalogRetry);
  catalogRetry = undefined;
  refreshing = true;
  byId('refresh').disabled = true;
  try {
    const response = await fetch(mount + '/api/cameras', { signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error('Catalog request failed');
    const { cameras, presentationIssue, go2rtcAvailable, inventoryAvailable: inventoryReady, sources } = await response.json();
    catalogReadyMs ??= Math.round(performance.now());
    const previouslyAvailable = new Set([...devices.values()].filter(camera => engineChoice(camera).available).map(camera => camera.id));
    inventoryAvailable = inventoryReady;
    byId('record-source-audio-setting').hidden = !canControl || !inventoryReady ||
      !cameras.some(camera => camera.features?.liveRecording || camera.features?.go2rtcRecording || camera.features?.archiveRecording);
    catalogNeedsRefresh = !go2rtcAvailable || !inventoryAvailable;
    catalogOrder = cameras.map(camera => camera.id);
    applyCatalogRows(cameras, sources);
    for (const group of selectedLenses.keys()) if (![...devices.values()].some(camera => camera.features?.group === group)) selectedLenses.delete(group);
    for (const [group, id] of xiaomiGroups) if (devices.get(id)?.features?.group !== group) xiaomiGroups.delete(group);
    if (order.length && !catalogNeedsRefresh) savePreferences();
    for (const camera of devices.values()) {
      if (!previouslyAvailable.has(camera.id) && engineChoice(camera).available && camera.retryTimer) {
        clearTimeout(camera.retryTimer);
        camera.retryTimer = undefined;
      }
    }
    syncCardReviewFullscreen();
    syncPresentation();
    reportCatalogIssue(presentationIssue === 'presentationInvalid' ? 'חלק מהגדרות שמות המצלמות והחדרים פגומות. הקובץ המקורי נשמר.'
      : presentationIssue === 'presentationUnreadable' ? 'קובץ שמות המצלמות והחדרים אינו נגיש.'
        : !go2rtcAvailable ? 'go2rtc אינו זמין כרגע.' : !inventoryAvailable ? 'פרטי חיבור Xiaomi אינם זמינים כרגע.' : '');
    if (focusId && !devices.has(focusId)) setFocus(undefined);
    byId('empty').hidden = !!order.length;
    byId('empty-title').textContent = catalogNeedsRefresh ? 'רשימת המצלמות אינה זמינה במלואה' : 'אין ערוצים מוגדרים';
    byId('empty-detail').textContent = catalogNeedsRefresh ? 'נסו לרענן את הרשימה לאחר שהשירותים יהיו זמינים.' : 'לאחר הגדרת מצלמות, רעננו את הרשימה.';
  } catch {
    catalogNeedsRefresh = true;
    inventoryAvailable = false;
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
    if (pageActive && !document.hidden) catalogRetry = setTimeout(refreshCatalog, catalogNeedsRefresh ? 15000 : 45000);
    reconcile();
    scheduleCatalogueRefresh(4000);
  }
}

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
  const showing = cardReview?.timelineVisible && cardReview.camera;
  const cameras = [...devices.values()];
  const occupiedGroups = new Set(cameras.filter(camera => camera.wanted || camera.player).map(camera => camera.features?.group).filter(Boolean));
  const candidates = [];
  for (const camera of cameras) {
    const power = cameraPower.get(camera.features?.group);
    if (power?.busy || power?.on === false || power?.on === null || camera.features?.powerPending ||
        !isDisplayed(camera) || !canUseNativeActions(camera) ||
        camera.features?.addressStatus !== 'ready' || isArchived(camera)) continue;
    const live = camera.features.catalogLiveTrial && camera.native && !camera.sharedNative && camera.live &&
      camera.catalogUnsupportedPlayer !== camera.player;
    const idle = camera.features.catalogWarmup && !camera.wanted && !camera.player && !occupiedGroups.has(camera.features.group);
    if (!live && !idle) continue;
    const nextAt = live ? Math.max(camera.catalogLiveAfter ?? 0, camera.liveSince + 1500) : camera.catalogIdleAfter ?? 0;
    const priority = camera === showing || camera.id === focusId || camera.id === fullscreenId ? 0 : live ? 1 : 2;
    candidates.push({ camera, viaLive: live, nextAt, priority });
  }
  const candidate = candidates.filter(value => value.nextAt <= now).sort((a, b) => a.priority - b.priority || a.nextAt - b.nextAt)[0];
  if (!candidate) {
    if (candidates.length) scheduleCatalogueRefresh(Math.max(100, Math.min(...candidates.map(value => value.nextAt)) - now));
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
    const headers = { 'X-Camera-Action': action };
    const body = viaLive ? JSON.stringify({ view: camera.owner, tab: liveTab }) : undefined;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch('/api/devices/' + camera.id + '/' + action, { method: 'POST', headers, body,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(58000)]) });
    const result = await response.json();
    if (response.ok && ['refreshed', 'fresh', 'deferred'].includes(result.status) && Number.isFinite(result.retryInMs)) {
      retry = Math.min(300000, Math.max(1000, result.retryInMs));
      cacheChanged = result.status !== 'deferred';
      if (!viaLive && result.status === 'deferred' && result.reason === 'connectionCooldown') {
        reserveCatalogConnectionRetry(camera, [...devices.values()], performance.now() + retry);
      }
    } else if (viaLive && ['unsupported', 'sessionExpired'].includes(result.error) && camera.player === player) {
      camera.catalogUnsupportedPlayer = player;
    }
  } catch { /* The catalogue panel keeps its saved data and manual refresh. */ }
  finally {
    camera[deadline] = Math.max(camera[deadline] ?? 0, performance.now() + retry + Math.random() * 1000);
    catalogueWarmup = undefined;
    camera.review?.backgroundChanged(cacheChanged);
    scheduleCatalogueRefresh(350);
  }
}

const viewSettings = document.querySelector('.view-settings');
const viewSummary = viewSettings.querySelector(':scope > summary');
const viewOptions = viewSettings.querySelector('.view-options');
const accountDialog = byId('xiaomi-account');
if (!mount && accountDialog) {
  const open = byId('xiaomi-account-open');
  const status = byId('xiaomi-account-status');
  const preview = byId('xiaomi-account-preview');
  const enroll = byId('xiaomi-account-import');
  const sync = byId('xiaomi-account-refresh');
  const savedForm = byId('xiaomi-saved-accounts');
  const savedStatus = byId('xiaomi-saved-status');
  const forget = byId('xiaomi-account-remove');
  const savedSelect = savedForm.elements.account;
  const buttons = [preview, enroll, sync, forget, savedSelect];
  let task;
  const signIn = byId('xiaomi-signin');
  const confirmation = byId('xiaomi-confirm');
  const captcha = byId('xiaomi-captcha');
  let login;
  let key;
  let savedAccounts = [];
  const showSavedState = () => {
    const account = savedAccounts.find(item => item.id === savedSelect.value);
    if (!account) { savedStatus.textContent = ''; return; }
    const states = {
      complete: 'הרשימה אומתה', partial: 'הרשימה חלקית', authRequired: 'נדרשת כניסה מחדש',
      timedOut: 'פג הזמן לרענון', unavailable: 'הרענון לא הצליח',
    };
    const details = [states[account.state] ?? 'ממתין לרענון מלא'];
    if (account.lastComplete) details.push('אימות מלא אחרון ' + new Date(account.lastComplete).toLocaleString('he-IL'));
    if (account.missingChannels) details.push('ערוצים שנשמרו וחסרים ברשימה: ' + account.missingChannels);
    savedStatus.textContent = details.join(' · ');
  };
  savedSelect.addEventListener('change', showSavedState);
  function cancelSignIn() {
    login?.abort();
    if (key) void fetch('/api/xiaomi-account/signin', { method: 'POST', keepalive: true,
      headers: { 'X-Camera-Action': 'xiaomi-account', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', key }) }).catch(() => {});
    key = undefined;
    signIn.reset();
    confirmation.reset();
    signIn.hidden = confirmation.hidden = captcha.hidden = true;
    captcha.removeAttribute('src');
  }
  const showAccount = async () => {
    const response = await fetch('/api/xiaomi-account', { signal: AbortSignal.timeout(6500) });
    if (!response.ok) throw new Error('לא ניתן לקרוא כרגע את חשבונות Xiaomi השמורים ב־Windows.');
    const { accounts, saved = [] } = await response.json();
    savedAccounts = saved;
    const selected = savedSelect.value;
    const regions = new Map(Array.from(signIn.elements.region.options, item => [item.value, item.textContent]));
    savedSelect.replaceChildren(...saved.map((item, index) => new Option(
      (regions.get(item.region) ?? item.region) + (item.suffix ? ' · ' + item.suffix : ' · ' + (index + 1)), item.id)));
    if (saved.some(item => item.id === selected)) savedSelect.value = selected;
    showSavedState();
    savedForm.hidden = saved.length === 0;
    preview.hidden = accounts > 0;
    enroll.hidden = true;
    sync.hidden = !accounts;
    status.textContent = accounts
      ? 'חשבונות מוגנים: ' + accounts
      : 'אפשר לבדוק ולייבא את החשבון שכבר הוגדר בשירות Camera.';
  };
  open.hidden = false;
  open.addEventListener('click', async () => {
    status.textContent = 'בודק את החשבון…';
    buttons.forEach(button => { button.disabled = true; });
    viewSettings.open = false;
    accountDialog.showModal();
    try { await showAccount(); }
    catch (error) { status.textContent = error.message; }
    finally { buttons.forEach(button => { button.disabled = false; }); }
  });
  accountDialog.addEventListener('close', () => { task?.abort(); cancelSignIn(); });
  window.addEventListener('pagehide', cancelSignIn);
  savedForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (task || login || key || !/^[a-f0-9]{64}$/.test(savedSelect.value)) return;
    const selected = savedSelect.value;
    const label = savedSelect.selectedOptions[0].textContent;
    if (!confirm('לנתק את חשבון Xiaomi השמור ב־HomeHub (' + label + ')? השידורים הישירים של החשבון ייסגרו.')) return;
    const controller = task = new AbortController();
    buttons.forEach(item => { item.disabled = true; });
    status.textContent = 'מנתק את החשבון…';
    try {
      const response = await fetch('/api/xiaomi-account/saved/' + selected, { method: 'DELETE',
        headers: { 'X-Camera-Action': 'xiaomi-account' }, signal: controller.signal });
      if (!response.ok) throw new Error('ניתוק החשבון לא הושלם. אפשר לנסות שוב.');
      const result = await response.json();
      await showAccount();
      void refreshCatalog();
      if (!controller.signal.aborted) status.textContent = result.removed ? 'החשבון השמור נותק.' : 'החשבון כבר אינו שמור.';
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    } finally {
      task = undefined;
      buttons.forEach(item => { item.disabled = false; });
    }
  });
  byId('xiaomi-signin-open').addEventListener('click', () => {
    if (!login && !key) {
      signIn.hidden = false;
      signIn.elements.username.focus();
    }
  });
  for (const [form, action] of [[signIn, 'start'], [confirmation, 'answer']]) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (login || task) return;
      const fields = Object.fromEntries(new FormData(form));
      form.reset();
      const controller = login = new AbortController();
      form.querySelector('button').disabled = true;
      buttons.forEach(item => { item.disabled = true; });
      status.textContent = 'מתחבר ל־Xiaomi…';
      try {
        const response = await fetch('/api/xiaomi-account/signin', { method: 'POST',
          headers: { 'X-Camera-Action': 'xiaomi-account', 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({ ...fields, action, key }),
        });
        if (!response.ok) throw new Error(response.status === 429
          ? 'אפשר לנסות שוב בעוד רגע.' : 'Xiaomi לא השלים את האימות. בדקו את הנתונים ונסו שוב.');
        const result = await response.json();
        if (controller.signal.aborted) return;
        key = result.key;
        signIn.hidden = true;
        confirmation.hidden = result.state === 'connected';
        captcha.hidden = result.state !== 'captcha';
        if (result.state === 'captcha') captcha.src = result.image;
        else captcha.removeAttribute('src');
        if (result.state === 'connected') {
          await showAccount();
          void refreshCatalog();
        } else {
          status.textContent = result.state === 'captcha'
            ? 'הקלידו את הקוד שבתמונה.' : 'הקלידו את קוד האימות ש־Xiaomi שלחה.';
          confirmation.elements.code.focus();
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          cancelSignIn();
          signIn.hidden = false;
          status.textContent = error.message;
        }
      } finally {
        login = undefined;
        form.querySelector('button').disabled = false;
        buttons.forEach(item => { item.disabled = false; });
      }
    });
  }
  for (const [button, action] of [[preview, 'preview'], [enroll, 'import'], [sync, 'refresh']]) {
    button.addEventListener('click', async () => {
      if (task) return;
      const selected = savedSelect.value;
      if (action === 'refresh' && !/^[a-f0-9]{64}$/.test(selected)) return;
      const controller = task = new AbortController();
      buttons.forEach(item => { item.disabled = true; });
      status.textContent = 'קורא את רשימת המצלמות מ־Xiaomi…';
      try {
        const path = action === 'refresh' ? 'saved/' + selected + '/refresh' : action;
        const response = await fetch('/api/xiaomi-account/' + path, { method: 'POST',
          headers: { 'X-Camera-Action': 'xiaomi-account' }, signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error === 'profileSignIn'
          ? 'Xiaomi לא קיבל את האימות של החשבון.' : 'הפעולה לא הושלמה. אפשר לנסות שוב בעוד רגע.');
        if (action !== 'preview') {
          await showAccount();
          void refreshCatalog();
        }
        if (controller.signal.aborted) return;
        const completed = result.refreshedAccounts > 0;
        status.textContent = completed
          ? 'נמצאו ' + result.discoveredDevices + ' מצלמות ו־' + result.matchedChannels + ' ערוצים תואמים. ' +
            (result.completeness === 'complete'
              ? 'ערוצים קיימים נשמרו.'
              : 'ייתכן שרשימת Xiaomi חלקית. ערוצים קיימים נשמרו.')
          : 'לא התקבלה רשימה מאומתת של מצלמות מהחשבון.';
        if (action === 'preview') enroll.hidden = !completed || result.refreshedAccounts !== result.configuredAccounts;
      } catch (error) {
        if (!controller.signal.aborted) status.textContent = error.message;
      } finally {
        task = undefined;
        buttons.forEach(item => { item.disabled = false; });
      }
    });
  }
}
function positionSettings() {
  const anchor = viewSummary.getBoundingClientRect();
  const gutter = 12;
  const width = Math.min(320, innerWidth - gutter * 2);
  const top = Math.min(anchor.bottom + 8, Math.max(gutter, innerHeight - 140));
  viewOptions.style.left = Math.max(gutter, Math.min(anchor.left, innerWidth - width - gutter)) + 'px';
  viewOptions.style.top = top + 'px';
  viewOptions.style.width = width + 'px';
  viewOptions.style.maxHeight = Math.max(0, innerHeight - top - gutter) + 'px';
  viewOptions.dataset.positioned = '';
}
// The summary's default action opens details after click dispatch. Set the
// geometry in that same task, before the first paint of the open panel.
viewSummary.addEventListener('click', () => { if (!viewSettings.open) positionSettings(); });
function updateSettingsPosition() {
  if (viewSettings.open) positionSettings();
  else delete viewOptions.dataset.positioned;
}
viewSettings.addEventListener('toggle', updateSettingsPosition);
window.addEventListener('resize', updateSettingsPosition);
window.addEventListener('scroll', updateSettingsPosition, { passive: true });
updateSettingsPosition();
document.addEventListener('pointerdown', event => {
  if (viewSettings.open && !viewSettings.contains(event.target)) viewSettings.open = false;
});
document.addEventListener('focusin', event => {
  if (viewSettings.open && !viewSettings.contains(event.target)) viewSettings.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && viewSettings.open) {
    event.preventDefault();
    viewSettings.open = false;
    viewSummary.focus();
  }
});

byId('columns').value = preferences.columns;
grid.dataset.columns = preferences.columns;
byId('stream-policy').value = preferences.policy;
byId('live-engine').value = preferences.engine;
byId('live-engine').addEventListener('change', event => {
  if (!engines.has(event.target.value)) return;
  preferences.engine = event.target.value;
  xiaomiGroups.clear();
  for (const camera of devices.values()) if (camera.wanted) setWanted(camera, true, true);
  savePreferences();
  syncPresentation();
});
function refreshLiveQualityPreferences() {
  defaultQualityControl.render(liveQualityPreference.defaultValue);
  for (const camera of devices.values()) {
    camera.quality.setValue(liveQualityPreference.valueFor(camera.layoutId));
    updateQuality(camera);
    void applyLiveQuality(camera, true);
  }
}
const defaultQualityStatus = byId('default-live-quality-status');
if (!canControl) byId('default-live-quality').closest('.quality-setting').hidden = true;
const defaultQualityControl = bindDefaultLiveQuality(byId('default-live-quality'), {
  initial: liveQualityPreference.defaultValue,
  change(value) {
    const saved = liveQualityPreference.setAll(value);
    refreshLiveQualityPreferences();
    defaultQualityStatus.textContent = saved
      ? 'הבחירה הוחלה על כל המצלמות.'
      : 'הבחירה הוחלה בתצוגה זו, אך לא ניתן לשמור אותה בדפדפן.';
  },
});
window.addEventListener('storage', event => {
  if (event.storageArea !== qualityStorage || (event.key !== liveQualityKey && event.key !== null)) return;
  // Read the latest record rather than an older queued storage event.
  try {
    if (liveQualityPreference.sync(qualityStorage.getItem(liveQualityKey))) {
      refreshLiveQualityPreferences();
      defaultQualityStatus.textContent = '';
    }
  } catch { /* Keep the current view usable. */ }
});
byId('live-dual-view').checked = preferences.dualView;
byId('live-dual-view').addEventListener('change', event => {
  preferences.dualView = event.target.checked;
  savePreferences();
  syncPresentation();
});
byId('audio-by-default').checked = preferences.audioByDefault;
byId('audio-by-default').addEventListener('change', event => {
  preferences.audioByDefault = event.target.checked;
  for (const camera of devices.values()) {
    camera.soundEnabled = preferences.audioByDefault;
    camera.audioBlocked = false;
    updateTile(camera);
    if (camera.soundEnabled && camera.live && !camera.archivePaused) camera.player?.resume();
  }
  if (cardReview?.claimed) cardReview.setDefaultAudio(preferences.audioByDefault);
  savePreferences();
});
byId('live-volume').value = preferences.volume;
byId('resume-selection').checked = preferences.resumeSelection;
byId('resume-selection').addEventListener('change', event => {
  preferences.resumeSelection = event.target.checked;
  if (!preferences.resumeSelection) preferences.selected.clear();
  savePreferences();
});
byId('stream-policy').addEventListener('change', event => {
  if (!policies.has(event.target.value)) return;
  preferences.policy = event.target.value;
  savePreferences();
  syncVisibility();
});
byId('live-volume').addEventListener('input', event => {
  preferences.volume = Number(event.target.value);
  for (const item of devices.values()) {
    item.archiveVolume = undefined;
    updateTile(item);
  }
});
byId('live-volume').addEventListener('change', savePreferences);
byId('reset-layout').addEventListener('click', () => {
  preferences.columns = byId('columns').value = grid.dataset.columns = 'auto';
  preferences.large.clear();
  preferences.groupRooms = groupRooms.checked = true;
  order = catalogOrder.filter(id => devices.has(id));
  renderOrder();
  for (const camera of devices.values()) updateTile(camera);
  cameraLayout.update();
  savePreferences();
  byId('layout-announcement').textContent = 'הפריסה אופסה';
});
const layoutSelect = byId('saved-layouts');
const layoutName = byId('layout-name');
const deleteLayout = byId('delete-layout');
function listLayouts(name = '') {
  layoutSelect.replaceChildren(new Option('בחרו פריסה', ''),
    ...preferences.layouts.map(layout => new Option(layout.name, layout.name)));
  layoutSelect.value = name;
  deleteLayout.disabled = !layoutSelect.value;
}
listLayouts();
layoutSelect.addEventListener('change', () => {
  const layout = preferences.layouts.find(item => item.name === layoutSelect.value);
  deleteLayout.disabled = !layout;
  if (!layout) return;
  const byLayout = new Map([...devices.values()].map(camera => [camera.layoutId, camera.id]));
  const sorted = layout.order.map(id => byLayout.get(id) ?? id).filter(id => devices.has(id));
  order = [...new Set([...sorted, ...catalogOrder])];
  preferences.columns = grid.dataset.columns = byId('columns').value = layout.columns;
  preferences.large = new Set(layout.large);
  preferences.groupRooms = groupRooms.checked = layout.groupRooms !== false;
  renderOrder();
  for (const camera of devices.values()) updateTile(camera);
  cameraLayout.update();
  savePreferences();
  reconcile();
});
byId('save-layout').addEventListener('submit', event => {
  event.preventDefault();
  const name = layoutName.value.trim();
  if (!name || !order.length) return;
  if (preferences.layouts.length >= layoutLimit) {
    layoutName.setCustomValidity('אפשר לשמור עד שש פריסות. מחקו פריסה כדי לשמור אחת חדשה.');
  } else if (preferences.layouts.some(layout => layout.name === name)) {
    layoutName.setCustomValidity('כבר קיימת פריסה בשם הזה.');
  }
  if (!layoutName.reportValidity()) return;
  preferences.layouts.push({ name, columns: preferences.columns, order: order.map(id => devices.get(id).layoutId),
    large: [...preferences.large], groupRooms: preferences.groupRooms });
  layoutName.value = '';
  listLayouts();
  savePreferences();
  byId('layout-announcement').textContent = 'הפריסה נשמרה';
});
layoutName.addEventListener('input', () => layoutName.setCustomValidity(''));
deleteLayout.addEventListener('click', () => {
  preferences.layouts = preferences.layouts.filter(layout => layout.name !== layoutSelect.value);
  layoutName.setCustomValidity('');
  listLayouts();
  savePreferences();
  byId('layout-announcement').textContent = 'הפריסה השמורה נמחקה';
});
byId('check-service').addEventListener('click', async () => {
  const status = byId('service-status');
  const report = byId('save-service-report');
  report.hidden = true;
  status.hidden = false;
  status.textContent = 'בודק שירותים…';
  try {
    const result = await fetch(mount + '/health', { signal: AbortSignal.timeout(4500) });
    if (!result.ok) throw new Error('Camera Hub health is unavailable');
    const health = await result.json();
    const engine = !health.go2rtc.available ? 'go2rtc אינו זמין' : !health.go2rtc.streamsReadable
      ? 'go2rtc פועל, רשימת הערוצים אינה זמינה' : 'go2rtc ' + health.go2rtc.version;
    const issues = {
      missingExecutable: 'מנוע ההקלטות חסר',
      missingConfiguration: 'הגדרות המצלמות חסרות',
      invalidConfiguration: 'מנוע ההקלטות לא הצליח לקרוא את ההגדרות',
      inventoryUnavailable: 'מנוע ההקלטות לא השיב לבדיקת הקטלוג',
      unverifiedBuild: 'גרסת מנוע ההקלטות אינה תואמת למניפסט',
      addressSettingsInvalid: 'קובץ כתובות פגום. הקובץ המקורי נשמר',
      addressSettingsUnreadable: 'קובץ כתובות אינו נגיש',
    };
    const device = issues[health.device.issue] ?? 'מנוע ההקלטות זמין';
    const build = health.device.manifestVerified ? health.build : null;
    const bridge = build && /^\d+\.\d+\.\d+$/.test(build.baseVersion ?? '') ? 'Xiaomi מותאם · בסיס ' + build.baseVersion +
      (/^\d+\.\d+\.\d+$/.test(build.backportVersion ?? '') ? ' · תיקונים מ־' + build.backportVersion : '') +
      (/^[a-f0-9]{64}$/.test(build.sha256 ?? '') ? ' · בנייה ' + build.sha256.slice(0, 8) : '') +
      (/^\d+\.\d+\.\d+$/.test(build.go2rtcLibrary ?? '') ? ' · go2rtc פנימי ' + build.go2rtcLibrary : '') +
      ' · גיבוב תואם' : '';
    status.textContent = [engine, bridge, device].filter(Boolean).join(' · ') + ' · ' + health.device.sessions + ' חיבורים ישירים · ' +
      health.device.processes + ' תהליכי מצלמות' + (issues[health.device.addressSettingsIssue] ? ' · ' + issues[health.device.addressSettingsIssue] : '') +
      (health.device.addressRecoveryPending ? ' · שחזור כתובות ערוצים ממתין' : '') +
      (health.device.addressRecoveryOrphans ? ' · ' + health.device.addressRecoveryOrphans +
        ' עסקאות מתייחסות לערוצים ששונו או הוסרו. אפשר לחדש את השחזור בהחזרת הגדרת הערוצים.' : '') +
      (health.device.addressRecoveryIssue ? ' · יומן שחזור הכתובות אינו נגיש או פגום' : '');
    report.hidden = false;
  } catch {
    status.textContent = 'לא התקבל מענה מהשירות המקומי';
  }
});
byId('save-talk-probe').addEventListener('click', () => {
  if (!talkProbe) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(talkProbe)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'homehub-talk-lab.json';
  link.click();
  discardTalkProbe();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});
window.addEventListener('pagehide', discardTalkProbe);
byId('save-playback-report').addEventListener('click', async event => {
  const channels = order.flatMap((id, index) => {
    const camera = devices.get(id);
    const metrics = camera.player ? playbackMetrics(camera) : camera.lastPlayback;
    if (!metrics) return [];
    const totals = { ...camera.playbackTotals, failures: { ...camera.playbackTotals.failures } };
    if (camera.player) addPlaybackTotals(totals, metrics);
    return [{ slot: index + 1, active: Boolean(camera.player), ...metrics, totals, talk: camera.talk.metrics(),
      previousAttempt: camera.player ? camera.lastPlayback ?? null : null }];
  });
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const go2rtcVersion = await fetch(mount + '/health', { signal: AbortSignal.timeout(4500) })
      .then(response => response.ok ? response.json() : null)
      .then(health => /^v?\d+(?:\.\d+){1,3}$/.test(health?.go2rtc?.version ?? '') ? health.go2rtc.version : null)
      .catch(() => null);
    const batch = allStreams ? { firstMs: allStreams.firstMs, allMs: allStreams.allMs, requested: allStreams.requested,
      eligible: allStreams.eligible, unavailable: allStreams.requested - allStreams.eligible - allStreams.alternates,
      alternateLenses: allStreams.alternates,
      blocked: [...allStreams.remaining].filter(id => devices.get(id)?.recoveryBlocked).length,
      presented: allStreams.eligible - allStreams.remaining.size, cancelled: allStreams.cancelled } : null;
    const report = { schemaVersion: 2, go2rtcVersion, catalogReadyMs, firstLiveFrameMs, batch,
      activePlayers: channels.filter(channel => channel.active).length, channels };
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    link.download = 'homehub-camera-playback.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  } finally { button.disabled = false; }
});
byId('columns').addEventListener('change', event => {
  reorder.cancel();
  preferences.columns = event.target.value;
  grid.dataset.columns = preferences.columns;
  cameraLayout.update();
  savePreferences();
});
groupRooms.addEventListener('change', () => {
  preferences.groupRooms = groupRooms.checked;
  renderOrder();
  savePreferences();
});
byId('reorder').addEventListener('click', event => {
  editing = !editing;
  event.currentTarget.setAttribute('aria-pressed', String(editing));
  event.currentTarget.textContent = editing ? 'סיום עריכת מצלמות' : 'עריכת שמות וסדר מצלמות';
  byId('reorder-hint').hidden = !editing;
  grid.classList.toggle('is-editing', editing);
  renderOrder();
  viewSettings.open = false;
  viewSummary.focus({ preventScroll: true });
});
byId('start-all').addEventListener('click', () => {
  focusRequest?.abort();
  if (focusId) setFocus(undefined);
  allStreams = undefined;
  for (const camera of devices.values()) setWanted(camera, true);
  const available = order.filter(id => engineChoice(devices.get(id)).available);
  const eligible = available.filter(id => !alternateLens(devices.get(id)));
  const remaining = new Set(eligible.filter(id => !devices.get(id).live));
  allStreams = { startedAt: performance.now(), requested: order.length, eligible: eligible.length, remaining, cancelled: false,
    alternates: available.length - eligible.length, firstMs: remaining.size === eligible.length ? null : 0,
    allMs: remaining.size ? null : 0 };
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
byId('leave-focus').addEventListener('click', () => { focusRequest?.abort(); setFocus(undefined); });
byId('focus-previous').addEventListener('click', () => void requestFocus(order[order.indexOf(focusId) - 1]));
byId('focus-next').addEventListener('click', () => void requestFocus(order[order.indexOf(focusId) + 1]));
byId('retry-direct').addEventListener('click', () => {
  const camera = devices.get(focusId);
  if (!camera) return;
  setWanted(camera, true, true);
  syncPresentation();
});
byId('refresh').addEventListener('click', refreshCatalog);
byId('try-again').addEventListener('click', refreshCatalog);
function syncVisibility() {
  if (document.hidden) reorder.cancel();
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
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && focusId && !fullscreenId && !archive.active) setFocus(undefined);
});
window.addEventListener('pagehide', () => {
  pageActive = false;
  if (byId('camera-power-confirm').open) byId('camera-power-confirm').close('cancel');
  catalogueWarmup?.controller.abort();
  clearCatalogueWakeup();
  closeCardReview();
  focusRequest?.abort();
  for (const camera of devices.values()) {
    void camera.fullscreen.close(false);
    camera.recording.suspend();
    camera.controlOpening?.abort();
    releaseControl(camera);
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
    const { cameras } = JSON.parse(grid.dataset.cachedCatalog);
    applyCatalogRows(cameras, undefined, true);
  } catch { /* The current catalogue remains authoritative. */ }
  delete grid.dataset.cachedCatalog;
}
void refreshCatalog();

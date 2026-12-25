// The live camera page: what it knows about its cameras, and the view that shows it.
import { mount } from './runtime.js';
import { layoutState } from './browser-state.js';
import { mountLivePage } from './camera-shell.js';
import { observeShortcutSize, shortcutMode } from './home-shortcuts.js';
import { readCameraPreferences } from './layout-preference.js';
import { createLiveQualityPreference } from './live-quality-preference.js';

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
 */

/**
 * One camera on the page: its card, what the person asked for, and the connection that is open now.
 * @typedef {{
 *   id: string, layoutId: string, sourceName: string, name: string, alias: string, room: string, owner: string,
 *   tile: ReturnType<typeof import('./camera-shell.js').mountCameraCard>,
 *   card: HTMLElement, layer: HTMLElement, timeline: HTMLElement, controlsLifetime: AbortController,
 *   wanted: boolean, live: boolean, inView: boolean, soundEnabled: boolean, desiredNative: boolean, retries: number,
 *   moveState: {busy: boolean, status: string}, player: Player | null,
 *   talk: ReturnType<typeof import('./live-talk.js').bindLiveTalk>, recording: ReturnType<typeof import('./live-recording.js').bindLiveRecording>,
 *   fullscreen: ReturnType<typeof import('./archive-presentation.js').bindFullscreen>, zoom: ReturnType<typeof import('./video-zoom.js').attachZoom>, cancelMove: () => void,
 *   review?: ReturnType<typeof import('./camera-card-review.js').bindCardReview<Camera>>, session?: ReturnType<typeof import('./live-session.js').startLiveSession<Player>> | undefined,
 *   features?: import('./camera-inventory.js').Features | undefined, membership?: CameraRow['membership'],
 *   go2rtcAvailable?: boolean | undefined, go2rtcConfigured?: boolean | undefined, catalogPending?: boolean,
 *   native?: boolean, sharedNative?: boolean, archivePaused?: boolean, stalled?: boolean, autoplayBlocked?: boolean,
 *   audioBlocked?: boolean, displayed?: boolean, mounting?: boolean, focusAutoplay?: boolean, useWebRTC?: boolean,
 *   nativeFailed?: boolean, nativeRetries?: number, recoveryBlocked?: boolean, authAddressBlocked?: boolean,
 *   engineAuthBlocked?: boolean, engineRepairAttempted?: boolean, error?: string | undefined,
 *   networkWarning?: string | undefined, attempt?: Attempt, lastPlayback?: ReturnType<typeof import('./playback-metrics.js').playbackMetrics>,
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
export const byId = id => /** @type {HTMLElement} */ (document.getElementById(id));
/** @type {HTMLMetaElement | null} */
export const role = document.querySelector('meta[name="homehub-gateway-role"]');

/**
 * What the parts of the page share. Each part changes only the values of its own subject.
 * @type {{
 *   canControl: boolean, active: boolean, inventoryAvailable: boolean, backgroundPaused: boolean,
 *   order: string[], roomFilter: string, focusId: string | undefined, fullscreenId: string | undefined,
 *   editing: boolean, refreshing: boolean, tileActionsCamera: Camera | undefined,
 *   focusRequest: AbortController | undefined, talkSoundId: string | undefined,
 *   talkProbeMode: 'off' | '20' | '40', recordAudio: boolean,
 *   catalogRetry: Timer | undefined, catalogOrder: string[], presentationRevision: number,
 *   queueTimer: Timer | undefined, hiddenTimer: Timer | undefined, playbackRequest: AbortController | undefined,
 *   catalogReadyMs: number | undefined, firstLiveFrameMs: number | undefined,
 *   catalogueWarmup: {controller: AbortController, camera: Camera, viaLive: boolean} | undefined,
 *   archiveGroup: string | undefined, archiveLiveId: string | undefined, otherArchives: Set<string>,
 *   cardReview: Camera['review'] | undefined,
 *   allStreams: {
 *     startedAt: number, requested: number, eligible: number, remaining: Set<string>, cancelled: boolean,
 *     alternates: number, firstMs: number | null, allMs: number | null
 *   } | undefined
 * }}
 */
export const page = {
  // A mount is a transport, not a permission. Fail closed for a mounted page
  // without a role (including an older gateway). Local access is unchanged.
  canControl: !mount || role?.content === 'control',
  active: true,
  inventoryAvailable: false,
  backgroundPaused: false,
  order: [],
  roomFilter: '',
  focusId: undefined,
  fullscreenId: undefined,
  editing: false,
  refreshing: false,
  tileActionsCamera: undefined,
  focusRequest: undefined,
  talkSoundId: undefined,
  talkProbeMode: 'off',
  recordAudio: true,
  catalogRetry: undefined,
  catalogOrder: [],
  presentationRevision: 0,
  queueTimer: undefined,
  hiddenTimer: undefined,
  playbackRequest: undefined,
  catalogReadyMs: undefined,
  firstLiveFrameMs: undefined,
  catalogueWarmup: undefined,
  // The camera whose recordings are open, here or in another tab.
  archiveGroup: undefined,
  archiveLiveId: undefined,
  otherArchives: new Set(),
  cardReview: undefined,
  // The last request to start all cameras, and how long its pictures took.
  allStreams: undefined,
};
// Looking up no camera, or the group of a camera without one, finds nothing.
/** @type {Map<string | undefined, Camera>} */
export const devices = new Map();
/** @type {Map<string | undefined, {on?: boolean | null, busy?: boolean}>} */
export const cameraPower = new Map();
/** @type {Map<string | undefined, string>} */
export const selectedLenses = new Map();
/** @type {Map<string | undefined, string>} */
export const xiaomiGroups = new Map();
export const shortcut = shortcutMode();
await layoutState;
export const preferences = readCameraPreferences();
/** @type {Storage | undefined} */
export let qualityStorage;
try {
  qualityStorage = localStorage;
} catch {
  /* Storage is optional. */
}
export const liveQualityPreference = createLiveQualityPreference(qualityStorage);
if (shortcut) {
  document.documentElement.dataset.homeShortcut = 'true';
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
export const liveTab = crypto.randomUUID();

/** The list of cameras that the server left in the page, shown until the present one arrives. */
export const savedCatalog = byId('camera-grid').dataset.cachedCatalog;
export const pageView = mountLivePage(byId('live-page'), {
  columns: preferences.columns,
  engine: preferences.engine,
  policy: preferences.policy,
  audioByDefault: preferences.audioByDefault,
  volume: preferences.volume,
  dualView: preferences.dualView,
  resumeSelection: preferences.resumeSelection,
  layouts: preferences.layouts,
  quality: liveQualityPreference.defaultValue,
  canControl: page.canControl,
  localAccount: !mount,
});
/** Holds the cards of the cameras. The page shows it, and the cards move in it by themselves. */
export const grid = byId('camera-grid');

if (shortcut) {
  const surface = /** @type {HTMLElement} */ (document.querySelector('.cameras-main'));
  let stopSizing = observeShortcutSize(surface);
  window.addEventListener('pagehide', () => stopSizing());
  window.addEventListener('pageshow', event => {
    if (event.persisted) stopSizing = observeShortcutSize(surface);
  });
}

let announcements = 0;
/** Tells people who do not see the page what changed. @param {string} text */
export function announce(text) {
  pageView.update({ announcement: { id: ++announcements, text } });
}

/** The cameras of these ids that are on the page. @param {string[]} ids */
export function camerasOf(ids) {
  return ids.flatMap(id => devices.get(id) ?? []);
}

export { savedStreamPolicy, savedLiveEngine, savedDualView } from './layout-preference.js';

/**
 * What these rules read of a camera on the page.
 * @typedef {{
 *   id: string, wanted?: boolean, player?: unknown, mounting?: unknown, locating?: unknown,
 *   catalogIdleAfter?: number | undefined, authAddressBlocked?: boolean, engineAuthBlocked?: boolean,
 *   nextLocateAt?: number | undefined, features?: {group?: string} | undefined,
 *   archivePaused?: boolean, audioBlocked?: boolean, soundEnabled?: boolean
 * }} LiveCamera
 */

/**
 * @param {{
 *   preference: string, control?: unknown, supported?: boolean | undefined, useGroupGo2rtc?: unknown,
 *   go2rtcAvailable?: boolean | undefined, go2rtcConfigured?: boolean | undefined, groupGo2rtcConfigured?: boolean | null | undefined
 * }} state
 */
export function liveEngine({
  preference,
  control,
  supported,
  useGroupGo2rtc,
  go2rtcAvailable,
  go2rtcConfigured,
  groupGo2rtcConfigured = false,
}) {
  if (!control && preference === 'go2rtc') {
    if (go2rtcConfigured !== false) return { engine: 'go2rtc', available: go2rtcAvailable };
    if (groupGo2rtcConfigured !== false) return { engine: 'go2rtc', available: false, reason: 'groupGo2rtc' };
  }
  if (!control && useGroupGo2rtc) return { engine: 'go2rtc', available: true, reason: 'shared' };
  if (supported !== true)
    return { engine: 'xiaomi', available: false, reason: supported === false ? 'unsupported' : 'inventory' };
  return { engine: 'xiaomi', available: true };
}

/**
 * @template {LiveCamera} T
 * @param {T[]} cameras
 * @param {string | undefined} preferred
 * @param {string | undefined} focused
 */
export function exclusiveLens(cameras, preferred, focused) {
  const wanted = cameras.filter(camera => camera.wanted);
  return (
    wanted.find(camera => camera.id === focused) ??
    cameras.find(camera => camera.id === preferred) ??
    wanted.find(camera => camera.player) ??
    wanted[0]
  );
}

const nativeTransient = new Set([
  'connectionClosed',
  'transport',
  'addressConflict',
  'timedOut',
  'cameraUnavailable',
  'mediaBuffer',
  'initialFrameTimeout',
  'playbackStalled',
  'decodeError',
  'clipIncomplete',
  'sessionExpired',
  'engineUnavailable',
  'livePeerClosed',
  'liveReadTimeout',
  'liveReadEOF',
  'liveReadFailed',
]);

/** @param {string | undefined} failure */
export const nativeBusy = failure => ['cameraBusy', 'cameraInUse', 'archiveInUse'].includes(failure ?? '');

/** @param {string | undefined} failure @param {number} retries */
export function recoverNative(failure, retries) {
  // An invalid protocol reply may be transient, but do not loop forever.
  if (failure === 'deviceAuthResponse') return retries < 1 ? 'retry' : 'blocked';
  const busy = nativeBusy(failure);
  if (busy || nativeTransient.has(failure ?? '')) return retries < (busy ? 1 : 3) ? 'retry' : 'backoff';
  return 'blocked';
}

/**
 * @param {{
 *   policy: string, archiveOwner?: unknown, archived?: unknown, conflictingDevice?: unknown,
 *   background?: unknown, reviewing?: unknown, otherControl?: unknown
 * }} state
 */
export function suspendLive({
  archiveOwner,
  archived,
  conflictingDevice,
  policy,
  background,
  reviewing,
  otherControl,
}) {
  if (archiveOwner) return false;
  if (archived || conflictingDevice) return true;
  return policy !== 'keep' && Boolean(background || reviewing || (policy === 'economy' && otherControl));
}

// Talkback intentionally isolates its return audio to avoid competing feeds.
/** @param {LiveCamera} camera @param {string | undefined} [talking] */
export function liveSound(camera, talking) {
  return (
    !camera.archivePaused &&
    !camera.audioBlocked &&
    (talking === undefined ? camera.soundEnabled : talking === camera.id)
  );
}

// An automatic address probe requires exclusive access to the whole camera.
// A second lens may be opening even without a player. When both lenses
// are disconnected, one may locate while the other waits for it to finish.
export const nativeStablePlaybackMs = 60000;

/**
 * @template {LiveCamera} T
 * @param {T} camera
 * @param {T[]} peers
 */
function physicalPeers(camera, peers) {
  const group = camera.features?.group;
  return [camera, ...peers.filter(other => other !== camera && group && other.features?.group === group)];
}

/** @param {LiveCamera} camera @param {LiveCamera[]} peers */
export function canAutoLocate(camera, peers, now = Date.now()) {
  return physicalPeers(camera, peers).every(
    other =>
      now >= (other.nextLocateAt ?? 0) && (other === camera || !(other.player || other.mounting || other.locating)),
  );
}

// Once a session has delivered actual pictures, a broken connection is not
// evidence that the saved address was wrong. Reopen at that address first.
/**
 * @param {LiveCamera} camera
 * @param {LiveCamera[]} peers
 * @param {number | undefined} now
 * @param {string | undefined} failure
 * @param {number | null | undefined} [firstFrameMs]
 */
export function shouldLocateAfterTransport(camera, peers, now, failure, firstFrameMs) {
  return failure === 'transport' && firstFrameMs == null && canAutoLocate(camera, peers, now);
}

/** @param {LiveCamera} camera @param {LiveCamera[]} peers @param {number} until */
export function reserveAddressLookup(camera, peers, until) {
  for (const other of physicalPeers(camera, peers)) other.nextLocateAt = Math.max(other.nextLocateAt ?? 0, until);
}

/** @param {LiveCamera} camera @param {LiveCamera[]} peers @param {number} until */
export function reserveCatalogConnectionRetry(camera, peers, until) {
  for (const other of physicalPeers(camera, peers))
    other.catalogIdleAfter = Math.max(other.catalogIdleAfter ?? 0, until);
}

// A rejected MISS proof may have been presented to an obsolete address.
// Verify the account's reported address only when the whole device is idle;
// a rejection is never permission to weaken authentication or blindly retry.
/** @param {LiveCamera} camera @param {LiveCamera[]} peers @param {number} [now] */
export function canVerifyRejectedAddress(camera, peers, now) {
  return canAutoLocate(camera, peers, now);
}

/**
 * @template {LiveCamera} T
 * @param {T} camera
 * @param {T[]} peers
 * @param {unknown} addressChanged
 * @returns {T[]}
 */
export function verifiedAddressRetry(camera, peers, addressChanged) {
  if (addressChanged !== true) return [];
  const group = camera.features?.group;
  return peers.filter(
    other =>
      (other === camera || (group && other.features?.group === group)) &&
      other.authAddressBlocked &&
      other.wanted &&
      !other.player &&
      !other.mounting,
  );
}

/**
 * @template {LiveCamera} T
 * @param {T} camera
 * @param {T[]} peers
 */
export function repairedEnginePeers(camera, peers) {
  return physicalPeers(camera, peers).filter(
    other => other.engineAuthBlocked && other.wanted && !other.player && !other.mounting,
  );
}

/** @param {LiveCamera} camera @param {LiveCamera[]} peers */
export function groupLocationInProgress(camera, peers) {
  const group = camera.features?.group;
  return Boolean(group && peers.some(other => other !== camera && other.features?.group === group && other.locating));
}

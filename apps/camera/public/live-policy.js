// Legacy layouts automatically saved the old default (balanced). Migrate that
// value once; an explicit selection after this version is always respected.
export function savedStreamPolicy(layout) {
  const policy = layout?.policy;
  if (policy === 'economy' || policy === 'keep' || (policy === 'balanced' && layout.policyVersion === 1)) return policy;
  return 'keep';
}

// Engine intent is independent of enlargement and DOM visibility. A physical
// multi-channel device has only one exclusive bridge lease.
export function savedLiveEngine(layout) {
  return layout?.enginePreferenceVersion === 1 && layout.engine === 'go2rtc' ? 'go2rtc' : 'xiaomi';
}

export function savedDualView(layout) {
  return layout?.dualView !== false;
}

export function liveEngine({ preference, control, supported, useGroupGo2rtc, go2rtcAvailable, go2rtcConfigured,
  groupGo2rtcConfigured = false }) {
  if (!control && preference === 'go2rtc') {
    if (go2rtcConfigured !== false) return { engine: 'go2rtc', available: go2rtcAvailable };
    if (groupGo2rtcConfigured !== false) return { engine: 'go2rtc', available: false, reason: 'groupGo2rtc' };
  }
  if (!control && useGroupGo2rtc) return { engine: 'go2rtc', available: true, reason: 'shared' };
  if (supported !== true) return { engine: 'xiaomi', available: false, reason: supported === false ? 'unsupported' : 'inventory' };
  return { engine: 'xiaomi', available: true };
}

export function exclusiveLens(cameras, preferred, focused) {
  const wanted = cameras.filter(camera => camera.wanted);
  return wanted.find(camera => camera.id === focused) ?? cameras.find(camera => camera.id === preferred) ??
    wanted.find(camera => camera.player) ?? wanted[0];
}

const nativeTransient = new Set(['connectionClosed', 'transport', 'timedOut', 'cameraUnavailable', 'mediaBuffer',
  'initialFrameTimeout', 'playbackStalled', 'decodeError', 'clipIncomplete', 'sessionExpired', 'engineUnavailable',
  'livePeerClosed', 'liveReadTimeout', 'liveReadEOF', 'liveReadFailed']);

export const nativeBusy = failure => ['cameraBusy', 'cameraInUse', 'archiveInUse'].includes(failure);

export function recoverNative(failure, retries) {
  // An invalid protocol reply may be transient, but do not loop forever.
  if (failure === 'deviceAuthResponse') return retries < 1 ? 'retry' : 'blocked';
  const busy = nativeBusy(failure);
  if (busy || nativeTransient.has(failure)) return retries < (busy ? 1 : 3) ? 'retry' : 'backoff';
  return 'blocked';
}

export function suspendLive({ archiveOwner, archived, conflictingDevice, policy, background, reviewing, otherControl }) {
  if (archiveOwner) return false;
  if (archived || conflictingDevice) return true;
  return policy !== 'keep' && Boolean(background || reviewing || (policy === 'economy' && otherControl));
}

// Talkback intentionally isolates its return audio to avoid competing feeds.
export function liveSound(camera, talking) {
  return !camera.archivePaused && !camera.audioBlocked &&
    (talking === undefined ? camera.soundEnabled : talking === camera.id);
}

// An automatic address probe requires exclusive access to the whole camera.
// A second lens may be opening even without a player. When both lenses
// are disconnected, one may locate while the other waits for it to finish.
export const nativeStablePlaybackMs = 60000;

function physicalPeers(camera, peers) {
  const group = camera.features?.group;
  return [camera, ...peers.filter(other => other !== camera && group && other.features?.group === group)];
}

export function canAutoLocate(camera, peers, now = Date.now()) {
  return physicalPeers(camera, peers).every(other => now >= (other.nextLocateAt ?? 0) &&
    (other === camera || !(other.player || other.mounting || other.locating)));
}

// Once a session has delivered actual pictures, a broken connection is not
// evidence that the saved address was wrong. Reopen at that address first.
export function shouldLocateAfterTransport(camera, peers, now, failure, firstFrameMs) {
  return failure === 'transport' && firstFrameMs == null && canAutoLocate(camera, peers, now);
}

export function reserveAddressLookup(camera, peers, until) {
  for (const other of physicalPeers(camera, peers)) other.nextLocateAt = Math.max(other.nextLocateAt ?? 0, until);
}

export function reserveCatalogConnectionRetry(camera, peers, until) {
  for (const other of physicalPeers(camera, peers)) other.catalogIdleAfter = Math.max(other.catalogIdleAfter ?? 0, until);
}

// A rejected MISS proof may have been presented to an obsolete address.
// Verify the account's reported address only when the whole device is idle;
// a rejection is never permission to weaken authentication or blindly retry.
export function canVerifyRejectedAddress(camera, peers, now) {
  return canAutoLocate(camera, peers, now);
}

export function verifiedAddressRetry(camera, peers, addressChanged) {
  if (addressChanged !== true) return [];
  const group = camera.features?.group;
  return peers.filter(other => (other === camera || group && other.features?.group === group) &&
    other.authAddressBlocked && other.wanted && !other.player && !other.mounting);
}

export function groupLocationInProgress(camera, peers) {
  const group = camera.features?.group;
  return Boolean(group && peers.some(other => other !== camera && other.features?.group === group && other.locating));
}

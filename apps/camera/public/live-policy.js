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

export function liveEngine({ preference, control, supported, shared, go2rtcAvailable }) {
  if (!control && (preference === 'go2rtc' || shared)) {
    return { engine: 'go2rtc', available: go2rtcAvailable,
      ...(preference === 'xiaomi' && { reason: 'shared' }) };
  }
  if (supported !== true) return { engine: 'xiaomi', available: false, reason: supported === false ? 'unsupported' : 'inventory' };
  return { engine: 'xiaomi', available: true };
}

const nativeTransient = new Set(['connectionClosed', 'transport', 'timedOut', 'cameraUnavailable', 'mediaBuffer',
  'initialFrameTimeout', 'playbackStalled', 'decodeError', 'clipIncomplete', 'sessionExpired', 'engineUnavailable']);

export const nativeBusy = failure => ['cameraBusy', 'cameraInUse', 'archiveInUse'].includes(failure);

export function recoverNative(failure, retries) {
  const busy = nativeBusy(failure);
  if (busy || nativeTransient.has(failure)) return retries < (busy ? 1 : 3) ? 'retry' : 'backoff';
  return 'blocked';
}

export function suspendLive({ archiveOwner, archived, conflictingDevice, policy, background, reviewing, otherControl }) {
  if (archiveOwner) return false;
  if (archived || conflictingDevice) return true;
  return policy !== 'keep' && Boolean(background || reviewing || (policy === 'economy' && otherControl));
}

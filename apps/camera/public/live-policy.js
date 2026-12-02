// Legacy layouts automatically saved the old default (balanced). Migrate that
// value once; an explicit selection after this version is always respected.
export function savedStreamPolicy(layout) {
  const policy = layout?.policy;
  if (policy === 'economy' || policy === 'keep' || (policy === 'balanced' && layout.policyVersion === 1)) return policy;
  return 'keep';
}

// Engine intent is independent of enlargement and DOM visibility. A physical
// multi-channel device has only one exclusive bridge lease.
export function liveEngine({ preference, control, supported, failed, shared, authorization }) {
  if (preference !== 'xiaomi' && !control) {
    return authorization && supported && !shared && !failed
      ? { engine: 'xiaomi', reason: 'authorization' } : { engine: 'go2rtc' };
  }
  if (!supported) return { engine: 'go2rtc', reason: 'unsupported' };
  if (failed) return { engine: 'go2rtc', reason: 'failed' };
  if (shared && !control) return { engine: 'go2rtc', reason: 'shared' };
  return { engine: 'xiaomi' };
}

const nativeTransient = new Set(['connectionClosed', 'transport', 'timedOut', 'cameraUnavailable', 'mediaBuffer',
  'initialFrameTimeout', 'playbackStalled', 'decodeError', 'clipIncomplete', 'sessionExpired']);

export const nativeBusy = failure => ['cameraBusy', 'cameraInUse', 'archiveInUse'].includes(failure);

export function recoverNative(failure, retries, go2rtcRejected) {
  const busy = nativeBusy(failure);
  if ((busy || nativeTransient.has(failure)) && retries === 0) return 'retry';
  return go2rtcRejected || busy ? 'blocked' : 'fallback';
}

export function suspendLive({ archiveOwner, archived, conflictingDevice, policy, background, reviewing, otherControl }) {
  if (archiveOwner) return false;
  if (archived || conflictingDevice) return true;
  return policy !== 'keep' && Boolean(background || reviewing || (policy === 'economy' && otherControl));
}

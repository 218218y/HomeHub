// Engine intent is independent of enlargement and DOM visibility. A physical
// multi-channel device has only one exclusive bridge lease.
export function liveEngine({ preference, control, supported, failed, shared }) {
  if (preference !== 'xiaomi' && !control) return { engine: 'go2rtc' };
  if (!supported) return { engine: 'go2rtc', reason: 'unsupported' };
  if (failed) return { engine: 'go2rtc', reason: 'failed' };
  if (shared && !control) return { engine: 'go2rtc', reason: 'shared' };
  return { engine: 'xiaomi' };
}

export function suspendLive({ archiveOwner, archived, conflictingDevice, policy, background, reviewing, otherControl }) {
  if (archiveOwner) return false;
  if (archived || conflictingDevice) return true;
  return policy !== 'keep' && Boolean(background || reviewing || (policy === 'economy' && otherControl));
}

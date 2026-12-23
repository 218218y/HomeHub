// Background reads must not keep reopening the same physical camera after
// authentication/transport failures. Foreground requests are never fenced by
// this policy; they still obtain fresh cloud credentials and acquire the lease.
const delays = new Map([
  ['deviceAuthentication', 120000],
  ['deviceAuthResponse', 120000],
  ['profileSignIn', 120000],
  ['profileUnavailable', 120000],
  ['transport', 30000],
  ['addressConflict', 30000],
  ['livePeerClosed', 60000],
  ['liveReadTimeout', 60000],
  ['liveReadEOF', 60000],
  ['liveReadFailed', 60000],
]);

export function backgroundConnectionRecovery({ now = Date.now, capacity = 256 } = {}) {
  const failures = new Map();
  const key = target => JSON.stringify([target.group, target.xiaomiAccount ?? null]);
  return {
    failed(target, code, operation) {
      // Generic failure is not an authentication error, but failed shared
      // streaming or background work must not immediately open a new worker.
      const delay =
        delays.get(code) ??
        (code === 'cameraUnavailable' && ['sharedLive', 'catalog-warmup'].includes(operation) ? 60000 : 0);
      if (!target?.group || !delay) return;
      const id = key(target),
        at = now();
      const until = Math.max(at + delay, failures.get(id) ?? 0);
      failures.delete(id);
      failures.set(id, until);
      while (failures.size > capacity) failures.delete(failures.keys().next().value);
    },
    retryAt(target) {
      const id = key(target),
        until = failures.get(id) ?? 0;
      if (until > now()) return until;
      failures.delete(id);
      return 0;
    },
    authenticated(target) {
      failures.delete(key(target));
    },
  };
}

// Locate is advisory, not a foreground stream. A request inside the cooldown
// reports a deferred outcome and never opens a worker. Reserve under the
// physical camera lease so concurrent tabs/lenses cannot both pass the gate.
export function addressLookupGate({ now = () => performance.now(), interval = 60000, capacity = 256 } = {}) {
  const attempts = new Map();
  const remaining = group => Math.max(0, Math.ceil((attempts.get(group) ?? -Infinity) - now()));
  return {
    remaining,
    reserve(group) {
      const retryInMs = remaining(group);
      if (retryInMs) return retryInMs;
      attempts.delete(group);
      attempts.set(group, now() + interval);
      while (attempts.size > capacity) attempts.delete(attempts.keys().next().value);
      return 0;
    },
  };
}

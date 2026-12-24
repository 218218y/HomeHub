// Background reads must not keep reopening the same physical camera after
// authentication/transport failures. Foreground requests are never fenced by
// this policy; they still obtain fresh cloud credentials and acquire the lease.
const delays = new Map<string | undefined, number>([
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

interface Target {
  group: string;
  xiaomiAccount?: string;
}

export function backgroundConnectionRecovery({ now = Date.now, capacity = 256 } = {}) {
  const failures = new Map<string, number>();
  const key = (target: Target) => JSON.stringify([target.group, target.xiaomiAccount ?? null]);
  return {
    failed(target: Target | null | undefined, code: string | undefined, operation?: string) {
      // Generic failure is not an authentication error, but failed shared
      // streaming or background work must not immediately open a new worker.
      const delay =
        delays.get(code) ??
        (code === 'cameraUnavailable' && ['sharedLive', 'catalog-warmup'].includes(operation ?? '') ? 60000 : 0);
      if (!target?.group || !delay) return;
      const id = key(target),
        at = now();
      const until = Math.max(at + delay, failures.get(id) ?? 0);
      failures.delete(id);
      failures.set(id, until);
      while (failures.size > capacity) failures.delete(failures.keys().next().value!);
    },
    retryAt(target: Target) {
      const id = key(target),
        until = failures.get(id) ?? 0;
      if (until > now()) return until;
      failures.delete(id);
      return 0;
    },
    authenticated(target: Target) {
      failures.delete(key(target));
    },
  };
}

// Locate is advisory, not a foreground stream. A request inside the cooldown
// reports a deferred outcome and never opens a worker. Reserve under the
// physical camera lease so concurrent tabs/lenses cannot both pass the gate.
export function addressLookupGate({ now = () => performance.now(), interval = 60000, capacity = 256 } = {}) {
  const attempts = new Map<string, number>();
  const remaining = (group: string) => Math.max(0, Math.ceil((attempts.get(group) ?? -Infinity) - now()));
  return {
    remaining,
    reserve(group: string) {
      const retryInMs = remaining(group);
      if (retryInMs) return retryInMs;
      attempts.delete(group);
      attempts.set(group, now() + interval);
      while (attempts.size > capacity) attempts.delete(attempts.keys().next().value!);
      return 0;
    },
  };
}

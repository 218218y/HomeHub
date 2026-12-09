// Background reads must not keep reopening the same physical camera after
// authentication/transport failures. Foreground requests are never fenced by
// this policy; they still obtain fresh cloud credentials and acquire the lease.
const delays = new Map([
  ['deviceAuthentication', 120000], ['deviceAuthResponse', 120000],
  ['profileSignIn', 120000], ['profileUnavailable', 120000], ['transport', 30000],
]);

export function backgroundConnectionRecovery({ now = Date.now, capacity = 256 } = {}) {
  const failures = new Map();
  const key = target => JSON.stringify([target.group, target.xiaomiAccount ?? null]);
  return {
    failed(target, code) {
      if (!target?.group || !delays.has(code)) return;
      const id = key(target), at = now();
      const until = Math.max(at + delays.get(code), failures.get(id) ?? 0);
      failures.delete(id);
      failures.set(id, until);
      while (failures.size > capacity) failures.delete(failures.keys().next().value);
    },
    retryAt(target) {
      const id = key(target), until = failures.get(id) ?? 0;
      if (until > now()) return until;
      failures.delete(id);
      return 0;
    },
    authenticated(target) { failures.delete(key(target)); },
  };
}

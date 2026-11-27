const transientReadinessFailures = new Set(['healthUnavailable', 'engineCatalogUnavailable']);
const readinessLimitMs = 120000;

export function recoveryDecision(window, health, now) {
  const missed = health.live ? 0 : (window?.missed || 0) + 1;
  const persistent = health.live && !health.ready && transientReadinessFailures.has(health.reason);
  const startedAt = persistent ? (window?.reason === health.reason ? window.startedAt : now) : null;
  return { missed, startedAt, reason: persistent ? health.reason : null,
    restart: missed >= 3 || (startedAt !== null && now - startedAt >= readinessLimitMs) };
}

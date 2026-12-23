export interface HealthObservation {
  live: boolean | null;
  ready: boolean | null;
  reason: string | null;
  degraded?: boolean;
  engine?: boolean | null;
}

interface RecordedHealth extends HealthObservation {
  sampledAt: number;
}

interface Retry {
  failures: number;
  next: number;
  reason: string;
}

interface ComponentFacts {
  desired: 'stopped' | 'running' | null;
  processId: number | null;
  portOwnership: 'unknown' | 'unbound' | 'foreign' | 'owned';
  pointerMatches: boolean;
  invalid: boolean;
  recoveryReason: 'restoreRecoveryRequired' | 'versionRecoveryRequired' | null;
  inMaintenance: boolean;
}

export interface PortListener {
  protocol: string;
  port: number;
  pid: number;
  loopback: boolean;
}

export function portOwnership(
  rows: readonly PortListener[] | null,
  port: number,
  processId: number | null,
): ComponentFacts['portOwnership'] {
  if (!rows) return 'unknown';
  const entries = rows.filter(row => row.protocol === 'TCP' && row.port === port);
  if (!entries.length) return 'unbound';
  const [entry] = entries;
  return entries.length === 1 && entry && entry.pid === processId && entry.loopback === true ? 'owned' : 'foreign';
}

type ComponentStatus =
  'maintenance' | 'invalid' | 'conflict' | 'stopped' | 'ready' | 'degraded' | 'retrying' | 'starting' | 'missing';

const freshness = 15000;

export class HealthMonitor {
  readonly #observations = new Map<string, RecordedHealth>();
  readonly #retry = new Map<string, Retry>();

  record(component: string, observation: HealthObservation, now = Date.now()): void {
    this.#observations.set(component, { ...observation, sampledAt: now });
  }

  forget(component: string): void {
    this.#observations.delete(component);
  }

  fail(component: string, reason: string, now = Date.now()): void {
    const failures = (this.#retry.get(component)?.failures ?? 0) + 1;
    const backoff = failures >= 5 ? 300000 : 1000 * 2 ** failures;
    this.#retry.set(component, { failures, next: now + backoff, reason });
  }

  clearFailure(component: string): void {
    this.#retry.delete(component);
  }

  isBackoff(component: string, now = Date.now()): boolean {
    return (this.#retry.get(component)?.next ?? 0) > now;
  }

  describe(component: string, facts: ComponentFacts, now = Date.now()) {
    const observed = this.#observations.get(component);
    const current = observed && now - observed.sampledAt <= freshness ? observed : undefined;
    const health =
      facts.portOwnership === 'owned' &&
      facts.pointerMatches &&
      facts.desired === 'running' &&
      !facts.recoveryReason &&
      !facts.invalid &&
      !facts.inMaintenance
        ? current
        : undefined;
    const retry = this.#retry.get(component);
    let status: ComponentStatus;
    let reason: string | null = null;
    if (facts.recoveryReason) {
      status = 'maintenance';
      reason = facts.recoveryReason;
    } else if (facts.invalid) {
      status = 'invalid';
      reason = 'stateCheckFailed';
    } else if (facts.inMaintenance) status = 'maintenance';
    else if (facts.portOwnership === 'foreign') {
      status = 'conflict';
      reason = 'portConflict';
    } else if (facts.desired === 'stopped') status = 'stopped';
    else if (facts.processId !== null) {
      status = health?.ready && !health.degraded ? 'ready' : 'degraded';
      if (status === 'degraded') {
        reason =
          facts.portOwnership === 'unknown'
            ? 'networkOwnershipUnavailable'
            : facts.portOwnership === 'unbound'
              ? 'listenerNotOwned'
              : !facts.pointerMatches
                ? 'versionNotActive'
                : observed && !current
                  ? 'healthStatusExpired'
                  : health?.reason || 'waitingForHealth';
      }
    } else if (retry) {
      status = 'retrying';
      reason = retry.reason;
    } else status = facts.desired ? 'starting' : 'missing';

    return {
      status,
      reason,
      portOwnership: facts.portOwnership,
      routable: health?.ready === true,
      checkedAt: observed ? new Date(observed.sampledAt).toISOString() : null,
      liveness: health?.live ?? null,
      readiness: health?.ready ?? null,
      engineReady: health?.engine === true,
      recovery: retry
        ? {
            failures: retry.failures,
            nextAttemptAt: facts.processId === null ? new Date(retry.next).toISOString() : null,
          }
        : null,
    };
  }
}

interface HealthIdentity {
  service: string;
  version: string;
  processId: number | undefined;
  offline: boolean;
  readyField: string | undefined;
}

const cameraProblems = new Set([
  'addressSettingsInvalid',
  'addressSettingsUnreadable',
  'addressRecoveryUnreadable',
  'addressRecoveryOrphaned',
  'addressRecoveryPending',
  'archiveCacheCleanupPending',
  'unverifiedBuild',
  'nativeDeviceUnavailable',
  'engineUnavailable',
  'engineVersionMismatch',
]);

export function applicationHealth(
  component: string,
  identity: HealthIdentity,
  response: { ok: boolean; json: Record<string, unknown> },
  engine: boolean | null,
): HealthObservation {
  const { ok, json } = response;
  if (
    json['service'] !== identity.service ||
    json['version'] !== identity.version ||
    (Object.hasOwn(json, 'processId') && json['processId'] !== identity.processId) ||
    (identity.offline && json['preflight'] !== true)
  )
    return { live: false, ready: false, reason: 'healthIdentityMismatch', engine };

  const ready = ok && (!identity.readyField || json[identity.readyField] === true);
  const cameraProblem =
    component === 'camera' && typeof json['degradation'] === 'string' && cameraProblems.has(json['degradation'])
      ? json['degradation']
      : null;
  const catalog = json['go2rtc'];
  const catalogUnavailable =
    component === 'camera' &&
    catalog !== null &&
    typeof catalog === 'object' &&
    'available' in catalog &&
    catalog.available === true &&
    'streamsReadable' in catalog &&
    catalog.streamsReadable === false;
  return {
    live: true,
    ready,
    degraded: cameraProblem !== null,
    engine,
    reason: ready ? cameraProblem : catalogUnavailable ? 'engineCatalogUnavailable' : 'notReady',
  };
}

interface RecoveryWindow {
  missed: number;
  startedAt: number | null;
  reason: string | null;
}

const transientReadinessFailures = new Set(['healthUnavailable', 'engineCatalogUnavailable']);

export function recoveryDecision(
  window: RecoveryWindow | null | undefined,
  health: HealthObservation,
  now: number,
): RecoveryWindow & { restart: boolean } {
  const missed = health.live === false ? (window?.missed ?? 0) + 1 : 0;
  const persistent =
    health.live === true &&
    health.ready === false &&
    health.reason !== null &&
    transientReadinessFailures.has(health.reason) &&
    !(health.reason === 'engineCatalogUnavailable' && health.engine === false);
  const startedAt = persistent ? (window?.reason === health.reason ? (window.startedAt ?? now) : now) : null;
  return {
    missed,
    startedAt,
    reason: persistent ? health.reason : null,
    restart: missed >= 3 || (startedAt !== null && now - startedAt >= 120000),
  };
}

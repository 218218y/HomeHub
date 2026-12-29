// What the supervisor tells about itself. Everything here is given; nothing is read or asked.
import type { ManagedGroup } from './component-cycle.mts';
import type { ComponentState } from './component-state.mts';
import type { HealthMonitor } from './health-monitor.mts';
import { local } from './paths.mts';
import { alive } from './processes.mts';
import type { ReleaseIdentity } from './release-contract.mts';
import { componentPort, componentSpec, type ComponentId, type Registry } from './runtime-contract.mts';
import type { metadata } from './state.mts';

type VersionLabel = Awaited<ReturnType<typeof metadata>>;

/** One application as it is seen in one moment. */
export interface Inspection {
  current: ComponentState | null;
  group: ManagedGroup | undefined;
  processId: number | null;
  health: ReturnType<HealthMonitor['describe']> & { inMaintenance: boolean };
  /** Where the gateway sends the requests of the application, or null while it must not. */
  target: string | null;
}

export function gatewayTarget(
  registry: Registry,
  id: ComponentId,
  { routable, release, held }: { routable: boolean; release: ReleaseIdentity | undefined; held: boolean },
) {
  if (held || !routable) return null;
  // The Hub keeps its own addresses behind the gateway; an application must support a mounted path.
  const mounted = componentSpec(registry, id).gateway !== false && release?.gatewayPath === 1;
  return id === 'hub' || mounted ? local(componentPort(registry, id)) : null;
}

/** The lines of one application in the status. `trial` is set only while this Platform is on trial. */
export function componentReport(
  registry: Registry,
  id: ComponentId,
  { current, group, processId, target, health: { engineReady, ...health } }: Inspection,
  versions: { active: VersionLabel | null; previous: VersionLabel | null },
  trial?: 'pending' | 'checking' | 'verified' | 'failed',
) {
  const spec = componentSpec(registry, id);
  const port = componentPort(registry, id);
  return {
    id,
    label: spec.label,
    url: local(port) + spec.page,
    port,
    ...health,
    routable: Boolean(target),
    ...(trial && { trialVerification: trial }),
    desired: current?.desired ?? null,
    processId,
    ...versions,
    startedAt: group?.startedAt || null,
    ...(id === 'camera' && {
      dependency: {
        id: 'go2rtc',
        port: registry.ports.go2rtc,
        version: group?.engineVersion ?? null,
        processId: alive(group?.engine) ? group.engine.pid : null,
        ready: Boolean(engineReady && alive(group?.engine)),
      },
    }),
  };
}

/** What a support file takes from the status. */
interface SystemStatus {
  apps: ReturnType<typeof componentReport>[];
  automaticBackup: { status: unknown };
  restoreRecovery: unknown;
  restoreResumeFailures: unknown;
  versionRecovery: unknown;
  operationJournal: unknown;
  eventJournal: unknown;
  cluster: { mode: unknown; state: unknown; lastSync: unknown };
  lan: {
    enabled: boolean;
    listening: boolean;
    error: unknown;
    configError: unknown;
    listeners: readonly { id: string; scope?: unknown; listening: unknown; error: unknown; reason?: unknown }[];
  };
}

/** The part of a status that a support file may hold. A new field stays out of it until it is named here. */
export function supportReport(system: SystemStatus) {
  const { lan, cluster } = system;
  return {
    apps: system.apps.map(({ id, status, desired, reason, readiness, liveness, active }) => ({
      id,
      status,
      desired,
      reason,
      readiness,
      liveness,
      version: active?.version,
      buildId: active?.buildId,
    })),
    automaticBackup: { status: system.automaticBackup.status },
    restoreRecovery: system.restoreRecovery,
    restoreResumeFailures: system.restoreResumeFailures,
    versionRecovery: system.versionRecovery,
    operationJournal: system.operationJournal,
    eventJournal: system.eventJournal,
    cluster: { mode: cluster.mode, state: cluster.state, lastSync: cluster.lastSync },
    lan: {
      enabled: lan.enabled,
      listening: lan.listening,
      error: lan.error,
      configError: lan.configError,
      listeners: lan.listeners.map(({ id, scope, listening, error, reason }) => ({
        id,
        scope,
        listening,
        error,
        reason,
      })),
    },
  };
}

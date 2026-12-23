// Reading the shared ledger at the newest protocol both sides understand, with the
// negotiated answers cached so an older schema or coordinator is not probed every tick.
import { isUuid, jsonObject } from './control-plane.mts';
import type { Context, HistoryTransition, Run } from './dreame-run-protocol.mts';

type Rpc = (context: Context, transition: HistoryTransition) => Promise<Run | null>;
type MapHoldAvailability = {
  device: string;
  until: number;
  executor: string | null;
  supported: boolean;
  reachable: boolean;
};
const missingRpc = (error: unknown) => error instanceof Error && 'status' in error && error.status === 404;

export class RunLedger {
  #rpc: Rpc;
  #activeRead: { device: string; pending: Promise<Run | null> } | null = null;
  #shortcut: { device: string; until: number; ready: string | null; supported: boolean } | null = null;
  #area: { device: string; until: number; ready: string | null; supported: boolean } | null = null;
  #support = new Map<string, { device: string; until: number }>();
  #nativeHoldProbeAfter = 0;
  #stationProtocolProbeAfter = 0;
  #extendedProtocol: { supported: boolean; until: number; device: string } | null = null;
  #mapHoldReadiness: MapHoldAvailability | null = null;
  #mapHoldLookup: { device: string; result: Promise<MapHoldAvailability> } | null = null;

  constructor(rpc: Rpc) {
    this.#rpc = rpc;
  }

  async supportsExtendedPlans(context: Context) {
    const device = context.access.scope.device;
    const cached = this.#extendedProtocol;
    const now = performance.now();
    if (cached?.device === device && cached.until > now) return cached.supported;
    const supported = await context.api.dreameExtendedExecutor(device).then(isUuid, error => {
      if (!missingRpc(error)) throw error;
      return false;
    });
    this.#extendedProtocol = { supported, device, until: now + (supported ? 300_000 : 30_000) };
    return supported;
  }

  // Whether the cloud schema knows a protocol changes only with a migration, unlike who is ready
  // now. A heartbeat needs only the former, so it does not repeat the question every few seconds.
  async supports(context: Context, feature: 'mapHold' | 'shortcut' | 'area') {
    const device = context.access.scope.device;
    const cached = this.#support.get(feature);
    if (cached?.device === device && cached.until > performance.now()) return true;
    let supported: boolean;
    if (feature === 'mapHold') {
      const hold = await this.mapHoldAvailability(context);
      if (!hold.reachable) throw new Error('Dreame map hold availability could not be verified');
      supported = hold.supported;
    } else
      supported = (await (feature === 'shortcut' ? this.shortcutCapability(context) : this.areaCapability(context)))
        .supported;
    if (supported) this.#support.set(feature, { device, until: performance.now() + 300_000 });
    return supported;
  }

  async shortcutCapability(context: Context) {
    const device = context.access.scope.device;
    if (this.#shortcut?.device === device && this.#shortcut.until > performance.now()) return this.#shortcut;
    const reply = await context.api.dreameHistoryRun(device, { operation: 'shortcut_capability' }).catch(error => {
      if (!missingRpc(error) && !(error instanceof Error && 'status' in error && error.status === 400)) throw error;
      return null;
    });
    const result = reply === null ? {} : jsonObject(reply);
    if (result.protocol !== 2 || !(result.executor === null || isUuid(result.executor))) {
      return (this.#shortcut = { device, until: performance.now() + 15000, ready: null, supported: false });
    }
    return (this.#shortcut = { device, until: performance.now() + 2500, ready: result.executor, supported: true });
  }

  async areaCapability(context: Context) {
    const device = context.access.scope.device;
    if (this.#area?.device === device && this.#area.until > performance.now()) return this.#area;
    const reply = await context.api.dreameHistoryRun(device, { operation: 'area_capability' }).catch(error => {
      if (!missingRpc(error) && !(error instanceof Error && 'status' in error && error.status === 400)) throw error;
      return null;
    });
    const result = reply === null ? {} : jsonObject(reply);
    if (result.protocol !== 1 || !(result.executor === null || isUuid(result.executor))) {
      return (this.#area = { device, until: performance.now() + 15000, ready: null, supported: false });
    }
    return (this.#area = { device, until: performance.now() + 2500, ready: result.executor, supported: true });
  }

  async mapHoldAvailability(context: Context) {
    const device = context.access.scope.device;
    const cached = this.#mapHoldReadiness;
    if (cached?.device === device && cached.until > performance.now()) return cached;
    if (this.#mapHoldLookup?.device === device) return this.#mapHoldLookup.result;
    const result = (async () => {
      const availability = await context.api.dreameMapHoldExecutor?.(device).then(
        executor => ({ executor, supported: true, reachable: true, retry: 2500 }),
        error => ({
          executor: null,
          supported: !missingRpc(error) && cached?.device === device && cached.supported,
          reachable: missingRpc(error),
          retry: missingRpc(error) ? 30_000 : 2500,
        }),
      );
      return (this.#mapHoldReadiness = {
        device,
        executor: availability?.executor ?? null,
        supported: availability?.supported ?? false,
        reachable: availability?.reachable ?? true,
        until: performance.now() + (availability?.retry ?? 30_000),
      });
    })();
    this.#mapHoldLookup = { device, result };
    try {
      return await result;
    } finally {
      if (this.#mapHoldLookup?.result === result) this.#mapHoldLookup = null;
    }
  }

  async read(context: Context, runId?: string) {
    const target = runId ? { runId } : {};
    // The active run can be read even when no executor is ready. Only a
    // valid older response permits a downgrade; a transport error is unknown.
    if (performance.now() >= this.#nativeHoldProbeAfter) {
      for (const event of ['native-hold-v3', 'native-hold-v2', 'native-hold-v1']) {
        const run = await this.#rpc(context, { operation: 'read', ...target, event });
        if (!run || run.nativeHoldControl) return run;
      }
      this.#nativeHoldProbeAfter = performance.now() + 30_000;
    }
    const hold = await this.#rpc(context, { operation: 'read', ...target, event: 'map-hold-v1' });
    if (!hold || hold.mapHoldProtocol) return hold;
    if (performance.now() >= this.#stationProtocolProbeAfter) {
      const station = await this.#rpc(context, { operation: 'read', ...target, event: 'station-progress-v1' });
      if (!station || station.stationProgressProtocol) return station;
      this.#stationProtocolProbeAfter = performance.now() + 30_000;
    }
    const result = await this.#rpc(context, { operation: 'read', ...target, event: 'control-intent-v1' });
    return result && !result.controlIntentProtocol
      ? this.#rpc(context, { operation: 'read', ...target, event: 'control-state-v1' })
      : result;
  }

  readActive(context: Context) {
    const device = context.access.scope.device;
    if (this.#activeRead?.device === device) return this.#activeRead.pending;
    const pending = this.read(context).finally(() => {
      if (this.#activeRead?.pending === pending) this.#activeRead = null;
    });
    this.#activeRead = { device, pending };
    return pending;
  }
}

// Reading the shared ledger at the newest protocol both sides understand, with the
// negotiated answers cached so an older schema or coordinator is not probed every tick.
import { isUuid, jsonObject } from './control-plane.mts';
import type { Context, HistoryTransition, Run } from './dreame-run-protocol.mts';

type Rpc = (context: Context, transition: HistoryTransition) => Promise<Run | null>;

export class RunLedger {
  #rpc: Rpc;
  #activeRead: Promise<Run | null> | null = null;
  #shortcut: { device: string; until: number; ready: string | null; supported: boolean } | null = null;
  #area: { device: string; until: number; ready: string | null; supported: boolean } | null = null;
  #nativeHoldProbeAfter = 0;
  #stationProtocolProbeAfter = 0;
  #extendedProtocol: { supported: boolean; until: number; device: string } | null = null;
  #mapHoldReadiness: { device: string; until: number; executor: string | null; supported: boolean } | null = null;
  #mapHoldLookup: { device: string; result: Promise<{ executor: string | null; supported: boolean; device: string; until: number }> } | null = null;

  constructor(rpc: Rpc) { this.#rpc = rpc; }

  async supportsExtendedPlans(context: Context) {
    const device = context.access.scope.device;
    const cached = this.#extendedProtocol;
    const now = performance.now();
    if (cached?.device === device && cached.until > now) return cached.supported;
    const supported = await context.api.dreameExtendedExecutor(device).then(isUuid, () => false);
    this.#extendedProtocol = { supported, device, until: now + (supported ? 300_000 : 30_000) };
    return supported;
  }

  async shortcutCapability(context: Context) {
    const device = context.access.scope.device;
    if (this.#shortcut?.device === device && this.#shortcut.until > performance.now()) return this.#shortcut;
    try {
      const result = jsonObject(await context.api.dreameHistoryRun(device, { operation: 'shortcut_capability' }));
      if (result.protocol !== 2 || !(result.executor === null || isUuid(result.executor))) throw Error('Unsupported shortcut protocol');
      return this.#shortcut = { device, until: performance.now() + 2500, ready: result.executor, supported: true };
    } catch {
      return this.#shortcut = { device, until: performance.now() + 15000, ready: null, supported: false };
    }
  }

  async areaCapability(context: Context) {
    const device = context.access.scope.device;
    if (this.#area?.device === device && this.#area.until > performance.now()) return this.#area;
    try {
      const result = jsonObject(await context.api.dreameHistoryRun(device, { operation: 'area_capability' }));
      if (result.protocol !== 1 || !(result.executor === null || isUuid(result.executor))) throw Error('Unsupported area plan protocol');
      return this.#area = { device, until: performance.now() + 2500, ready: result.executor, supported: true };
    } catch {
      return this.#area = { device, until: performance.now() + 15000, ready: null, supported: false };
    }
  }

  async mapHoldAvailability(context: Context) {
    const device = context.access.scope.device;
    const cached = this.#mapHoldReadiness;
    if (cached?.device === device && cached.until > performance.now()) return cached;
    if (this.#mapHoldLookup?.device === device) return this.#mapHoldLookup.result;
    const result = (async () => {
      const availability = await context.api.dreameMapHoldExecutor?.(device)
        .then(executor => ({ executor, supported: true, retry: 2000 }), error => ({
          executor: null, supported: cached?.device === device && cached.supported,
          retry: error && typeof error === 'object' && error.status === 404 ? 30_000 : 2500,
        }));
      return this.#mapHoldReadiness = { device, executor: availability?.executor ?? null,
        supported: availability?.supported ?? false, until: performance.now() + (availability?.retry ?? 30_000) };
    })();
    this.#mapHoldLookup = { device, result };
    try { return await result; }
    finally { if (this.#mapHoldLookup?.result === result) this.#mapHoldLookup = null; }
  }

  async read(context: Context, runId?: string) {
    const target = runId ? { runId } : {};
    if ((await this.mapHoldAvailability(context)).supported) {
      if (performance.now() >= this.#nativeHoldProbeAfter) {
        const area = await this.#rpc(context, { operation: 'read', ...target, event: 'native-hold-v3' }).catch(() => undefined);
        if (area === null || area?.nativeHoldControl) return area;
        const current = await this.#rpc(context, { operation: 'read', ...target, event: 'native-hold-v2' }).catch(() => undefined);
        if (current === null || current?.nativeHoldControl) return current;
        const native = await this.#rpc(context, { operation: 'read', ...target, event: 'native-hold-v1' });
        if (!native || native.nativeHoldControl) return native;
        this.#nativeHoldProbeAfter = performance.now() + 30_000;
      }
      const hold = await this.#rpc(context, { operation: 'read', ...target, event: 'map-hold-v1' });
      if (!hold || hold.mapHoldProtocol) return hold;
    }
    if (performance.now() >= this.#stationProtocolProbeAfter) {
      const station = await this.#rpc(context, { operation: 'read', ...target, event: 'station-progress-v1' });
      if (!station || station.stationProgressProtocol) return station;
      this.#stationProtocolProbeAfter = performance.now() + 30_000;
    }
    const result = await this.#rpc(context, { operation: 'read', ...target, event: 'control-intent-v1' });
    return result && !result.controlIntentProtocol ?
      this.#rpc(context, { operation: 'read', ...target, event: 'control-state-v1' }) : result;
  }

  readActive(context: Context) {
    return this.#activeRead ??= this.read(context).finally(() => { this.#activeRead = null; });
  }

}

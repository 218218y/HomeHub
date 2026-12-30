import { cameraPowerKey, type SavedPower } from './camera-power-state.mts';
import { DeviceError } from './device-protocol.mts';
import type { runTool as runCameraTool } from './device-tool.mts';

export interface PowerTarget {
  group: string;
  did: string;
  model: string;
  xiaomiAccount?: string;
  power?: boolean;
  missing?: boolean;
}
interface PowerChange {
  on: boolean;
}
interface Observation {
  on: boolean;
  verifiedAt: string;
}
interface Journal {
  load: () => Promise<void>;
  get: (key: string) => SavedPower | undefined;
  set: (key: string, state: SavedPower | undefined) => Promise<void>;
}

// These families stopped delivering media while off and recovered after ON.
const qualifiedPowerModels = new Set([
  'isa.camera.hlc7',
  'chuangmi.camera.046c04',
  'chuangmi.camera.061a03',
  'mxiang.camera.c301',
  'mxiang.camera.moc006',
  'mxiang.camera.c500os',
]);
export const canSwitchPower = (target: PowerTarget | null | undefined) =>
  target?.power && !target.missing && qualifiedPowerModels.has(target.model);
const liveQualityModels = new Set([...qualifiedPowerModels, 'isa.camera.hlc9a']);
export const hasLiveQuality = (target: PowerTarget) => liveQualityModels.has(target.model) && !target.missing;
/** The AW200 goes on sending its picture while it is off, so it has settings and no switch. */
export const hasCameraSettings = (target: PowerTarget | null | undefined) =>
  Boolean(target?.power && hasLiveQuality(target));

// `now` measures elapsed time. The wall clock can be corrected backwards, which
// would keep an old reading fresh and postpone the next check.
export function createCameraPower({
  journal,
  runTool,
  now = () => performance.now(),
}: {
  journal: Journal;
  runTool: typeof runCameraTool;
  now?: () => number;
}) {
  const observations = new Map<string, { state: Observation; at: number }>();
  const reads = new Map<string, Promise<Observation>>();
  const writes = new Set<string>();
  const retryAt = new Map<string, number>();

  function assertPowered(target: PowerTarget) {
    if (writes.has(target.group)) throw new DeviceError('cameraBusy', 409);
    if (!canSwitchPower(target)) return;
    const saved = journal.get(cameraPowerKey(target));
    if (saved === 'off') throw new DeviceError('cameraOff', 409);
    if (saved) throw new DeviceError('powerUnverified', 409);
  }

  async function getPower(target: PowerTarget, signal: AbortSignal, options: object = {}) {
    const reply = await runTool(target, 'cameraPower', { powerLab: options }, signal);
    const result = JSON.parse(reply.toString());
    if (typeof result.on !== 'boolean') throw new DeviceError('powerUnverified', 502);
    const verifiedAt = new Date().toISOString();
    const state: Observation = { on: result.on, verifiedAt };
    return state;
  }

  async function rememberPower(key: string, state: Observation) {
    await journal.set(key, state.on ? undefined : 'off').catch(() => {
      throw new DeviceError('powerUnverified', 503);
    });
    observations.set(key, { state, at: now() });
    return state;
  }

  async function readPower(target: PowerTarget, signal: AbortSignal) {
    await journal.load();
    const key = cameraPowerKey(target);
    if (writes.has(target.group) || reads.has(target.group)) throw new DeviceError('cameraBusy', 409);
    const saved = observations.get(key);
    if (saved && now() - saved.at < 5000) return saved.state;
    if (reads.size >= 2) throw new DeviceError('cameraBusy', 429);
    const operation = getPower(target, signal).then(state => rememberPower(key, state));
    reads.set(target.group, operation);
    try {
      return await operation;
    } finally {
      reads.delete(target.group);
    }
  }

  async function changePower<T extends PowerTarget, C extends PowerChange>(
    target: T,
    request: C,
    signal: AbortSignal,
    prepareChange: (target: T, request: C, signal: AbortSignal) => Promise<unknown>,
  ) {
    await journal.load();
    const key = cameraPowerKey(target);
    if (writes.has(target.group)) throw new DeviceError('cameraBusy', 409);
    writes.add(target.group);
    try {
      await reads.get(target.group)?.catch(() => {});
      await prepareChange(target, request, signal);
      signal.throwIfAborted();
      await journal.set(key, 'verify').catch(() => {
        throw new DeviceError('powerUnverified', 503);
      });
      observations.delete(key);
      try {
        // Once the journal has committed, complete observation even if the requesting tab closes.
        const result = await getPower(target, AbortSignal.timeout(22000), request);
        if (result.on !== request.on) throw new DeviceError('powerUnverified', 502);
        return await rememberPower(key, result);
      } catch (error) {
        const observed = await getPower(target, AbortSignal.timeout(10000)).catch(() => null);
        if (observed) await rememberPower(key, observed);
        if (observed?.on === request.on) return observed;
        throw error;
      }
    } finally {
      writes.delete(target.group);
    }
  }

  function observeBlocked(targets: PowerTarget[]) {
    const blocked = new Map<string, PowerTarget>();
    for (const target of targets) {
      if (!canSwitchPower(target)) continue;
      const key = cameraPowerKey(target);
      if (journal.get(key) && !writes.has(target.group) && !reads.has(target.group)) blocked.set(key, target);
    }
    const availableReads = Math.max(0, 2 - reads.size);
    const due = [...blocked]
      .filter(([key]) => (retryAt.get(key) ?? -Infinity) <= now())
      .sort(([left], [right]) => (retryAt.get(left) ?? 0) - (retryAt.get(right) ?? 0))
      .slice(0, availableReads);
    for (const [key, target] of due) {
      retryAt.set(key, now() + 30000);
      if (retryAt.size > 128) retryAt.delete(retryAt.keys().next().value!);
      void readPower(target, AbortSignal.timeout(10000)).catch(() => {});
    }
  }

  function capability(target: PowerTarget) {
    if (!canSwitchPower(target)) return {};
    const key = cameraPowerKey(target);
    const saved = journal.get(key);
    const observed = observations.get(key)?.state;
    return {
      power: true,
      powerPending: saved === 'verify',
      ...(saved === 'off' ? { poweredOff: true } : observed?.on ? { poweredOff: false } : {}),
    };
  }

  return { load: journal.load, assertPowered, readPower, changePower, observeBlocked, capability };
}

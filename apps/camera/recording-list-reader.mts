// Reads the list of recordings from the card on a connection of its own. A camera accepts a few viewers, so a live
// picture goes on beside it. A recording, the motor and the care of the card still have the camera to themselves.
import { setTimeout as delay } from 'node:timers/promises';
import type { createCameraPower } from './camera-power.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import type { CameraTarget } from './device-inventory.mts';
import type { CameraOccupancy } from './device-occupancy.mts';
import { DeviceError } from './device-protocol.mts';
import { runTool } from './device-tool.mts';
import type { idleCatalog } from './idle-catalog.mts';

interface RecordingListOptions {
  occupancy: Pick<CameraOccupancy, 'busy' | 'controls' | 'shared'>;
  idleReads: ReturnType<typeof idleCatalog>;
  power: Pick<ReturnType<typeof createCameraPower>, 'load' | 'assertPowered'>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  addressProjecting: (group: string) => boolean;
}
export type RecordingListReader = ReturnType<typeof recordingListReader>;

/** A recording that was just closed gives the camera back within this time. */
const releaseWaitMs = 2300;

export function recordingListReader({
  occupancy: { busy, controls, shared },
  idleReads,
  power,
  backgroundRecovery,
  addressProjecting,
}: RecordingListOptions) {
  /** What keeps the list from being read now. A live picture does not. */
  function obstacle({ group }: CameraTarget) {
    const lease = busy.get(group);
    if (lease?.session?.review) return 'archiveInUse';
    const watched = lease?.session !== undefined || shared.has(group);
    return (lease && !watched) || controls.has(group) || addressProjecting(group) ? 'cameraBusy' : undefined;
  }

  /** One read of the card. The caller has registered it with `idleReads`, which ends it when the camera is needed. */
  async function read(target: CameraTarget, signal: AbortSignal): Promise<{ partial: boolean }> {
    await power.load();
    power.assertPowered(target);
    const reason = obstacle(target);
    if (reason) throw new DeviceError(reason, 409);
    try {
      const reply = await runTool(target, 'catalog', {}, signal);
      signal.throwIfAborted();
      backgroundRecovery.authenticated(target);
      return JSON.parse(reply.toString());
    } catch (error) {
      if (signal.aborted) throw new DeviceError('cameraCancelled', 499);
      if (error instanceof DeviceError) backgroundRecovery.failed(target, error.message);
      throw error;
    }
  }

  /** The read that somebody waits for. Work in the background gives way to it. */
  async function readNow(target: CameraTarget, signal: AbortSignal) {
    await idleReads.preempt(target.group);
    const until = performance.now() + releaseWaitMs;
    while (obstacle(target) && performance.now() < until) await delay(100, undefined, { signal });
    let list: { partial: boolean } | undefined;
    await idleReads.run(target.group, signal, async readSignal => {
      list = await read(target, readSignal);
    });
    if (!list) throw new DeviceError('cameraBusy', 409);
    return list;
  }

  return { obstacle, read, readNow };
}

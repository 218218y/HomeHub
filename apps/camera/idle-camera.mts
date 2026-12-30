// The way of long background work to a camera: only while nobody uses it, and out again as soon as somebody does.
import type { addressRecovery } from './address-recovery.mts';
import { addressKey } from './camera-persistence.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import type { CameraOccupancy } from './device-occupancy.mts';
import type { EngineStreams } from './camera-addresses.mts';
import type { idleCatalog } from './idle-catalog.mts';

export type Sources = Inventory['sources'];
export interface IdleRequest {
  target: CameraTarget;
  configured: Sources;
  revision: string | undefined;
}
interface IdleCameraOptions {
  occupancy: Pick<CameraOccupancy, 'busy' | 'controls' | 'liveFor' | 'exclusive'>;
  archives: { has: (group: string) => boolean };
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  recovery: Pick<ReturnType<typeof addressRecovery>, 'load'>;
  addressProjecting: (group: string) => boolean;
  engineUsesCamera: (did: string, configured: Sources, streams: EngineStreams) => boolean;
  readEngineStreams: (options: { signal: AbortSignal }) => Promise<EngineStreams | null>;
  prepareTarget: (target: CameraTarget, configured: Sources) => Promise<unknown>;
}
export type IdleCamera = ReturnType<typeof idleCamera>;

export function idleCamera({
  occupancy: { busy, controls, liveFor, exclusive },
  archives,
  idleReads,
  backgroundRecovery,
  recovery,
  addressProjecting,
  engineUsesCamera,
  readEngineStreams,
  prepareTarget,
}: IdleCameraOptions) {
  const occupied = (target: CameraTarget, configured: Sources) =>
    busy.has(target.group) ||
    controls.has(target.group) ||
    archives.has(target.group) ||
    addressProjecting(target.group) ||
    liveFor(target.did, configured);

  /** Prepares the address, and tells whether the camera and the account are still those of the request. */
  async function current({ target, configured, revision }: IdleRequest) {
    const records = await recovery.load().catch(() => null);
    if (!records || records[addressKey(target)]) return false;
    await prepareTarget(target, configured);
    return (await cameraInventory({ cachedOnly: true })).revision === revision;
  }

  /** Reads from the camera while it is free. Without a free camera `read` is not called at all. */
  async function use(request: IdleRequest, signal: AbortSignal, read: (signal: AbortSignal) => Promise<void>) {
    const { target, configured } = request;
    await idleReads.run(
      target.group,
      signal,
      async idleSignal => {
        if (occupied(target, configured) || !(await current(request))) return;
        idleSignal.throwIfAborted();
        if (occupied(target, configured)) return;
        await exclusive(
          target,
          idleSignal,
          async () => {
            const engine = await readEngineStreams({
              signal: AbortSignal.any([idleSignal, AbortSignal.timeout(2300)]),
            });
            idleSignal.throwIfAborted();
            if (
              backgroundRecovery.retryAt(target) ||
              !engine ||
              engineUsesCamera(target.did, configured, engine) ||
              liveFor(target.did, configured)
            )
              return;
            await read(idleSignal);
          },
          undefined,
          true,
        );
      },
      'fastVideo',
    );
  }

  return { current, use };
}

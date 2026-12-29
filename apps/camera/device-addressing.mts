// The address of each camera: the saved one, the one the engine uses, and a lookup when nothing answers.
// A change of the engine's streams is journalled, and settled here after an interruption.
import { applyCameraAddress, cameraAddresses, type UpdateStream } from './camera-addresses.mts';
import { addressKey, privateAddress } from './camera-persistence.mts';
import { addressRecovery, reconcileAddress } from './address-recovery.mts';
import { addressLookupGate } from './connection-recovery.mts';
import type { RememberError } from './device-failures.mts';
import type { CameraTarget, Inventory } from './device-inventory.mts';
import type { CameraOccupancy, ReadEngineStreams } from './device-occupancy.mts';
import { DeviceError } from './device-protocol.mts';
import { runTool } from './device-tool.mts';
import { dataDirectory } from './runtime-paths.mts';

type Sources = Inventory['sources'];

export type CameraAddressing = ReturnType<typeof createCameraAddressing>;

export function createCameraAddressing({
  occupancy: { busy, controls, liveFor },
  readEngineStreams,
  updateSource,
  rememberError,
}: {
  occupancy: Pick<CameraOccupancy, 'busy' | 'controls' | 'liveFor'>;
  readEngineStreams: ReadEngineStreams;
  updateSource: UpdateStream;
  rememberError: RememberError;
}) {
  const addressAttempts = addressLookupGate();
  const addressProjection = new Map<string, Promise<unknown>>();
  const recovery = addressRecovery(dataDirectory);
  const recoveryAttempts = new Map<string, { running?: Promise<boolean>; retryAt?: number }>();
  const addresses = cameraAddresses(dataDirectory);

  async function streams() {
    const state = await readEngineStreams();
    if (!state) throw new DeviceError('engineUnavailable', 503);
    return state;
  }

  async function prepareTarget(target: CameraTarget, configured: Sources) {
    if (!target.singleSource) return;
    const [records, { host: selected, issue: settingsIssue }] = await Promise.all([
      recovery.load().catch(() => null),
      addresses.committed(target),
    ]);
    if (settingsIssue) throw new DeviceError(settingsIssue, 409);
    const entry = records?.[addressKey(target)];
    if (
      !records ||
      (entry &&
        (![entry.desired, entry.previous].includes(selected ?? target.host) ||
          entry.channels.some(
            name => !configured.has(name) || addressKey(configured.get(name)!) !== addressKey(target),
          )))
    )
      throw new DeviceError('addressRecoveryPending', 503);
    // Native workers use the committed address. The go2rtc projection is
    // reconciled separately, and waitCamera still enforces exclusive ownership.
    target.connect = selected;
  }

  // One lookup for a camera whose lease the caller already holds. It reports
  // whether a different, verified address is now in use.
  async function relocate(target: CameraTarget, configured: Sources, signal: AbortSignal) {
    if (!target.singleSource || addressAttempts.reserve(target.group)) return false;
    try {
      if (await addresses.issue()) return false;
      const { addressChanged } = await locate(target, configured, signal);
      return addressChanged;
    } catch (error) {
      signal.throwIfAborted();
      rememberError(error, signal, target, 'locate');
      return false;
    }
  }

  async function locate(target: CameraTarget, configured: Sources, signal: AbortSignal, repair = false) {
    const { host } = repair
      ? { host: target.connect || target.host }
      : JSON.parse((await runTool(target, 'locate', {}, signal)).toString());
    signal.throwIfAborted();
    if (!privateAddress(host)) throw new DeviceError('addressLookupFailed');
    const currentSources = await readEngineStreams({ signal });
    signal.throwIfAborted();
    const previous = target.connect;
    const moved = host !== (previous || target.host);
    if (!currentSources || target.unprojected) {
      if (repair) throw new DeviceError('engineUnavailable', 503);
      if (moved) await addresses.save(target, host);
      target.connect = host;
      return { changed: moved, addressChanged: moved };
    }
    try {
      const updated = await applyCameraAddress(
        configured,
        currentSources,
        target,
        host,
        previous,
        updateSource,
        streams,
        moved ? () => addresses.save(target, host) : undefined,
        recovery.transaction(target, host, previous ?? target.host),
        repair,
      );
      target.connect = host;
      return { changed: moved || updated, addressChanged: moved };
    } catch {
      throw await addressFailure(target);
    }
  }

  // The engine's own stream follows the committed address. Pages that open together share one update.
  function projectAddress(target: CameraTarget, configured: Sources, host: string, previous: string) {
    let update = addressProjection.get(target.group);
    if (!update) {
      update = streams()
        .then(state =>
          applyCameraAddress(
            configured,
            state,
            target,
            host,
            previous,
            updateSource,
            streams,
            undefined,
            recovery.transaction(target, host, host),
          ),
        )
        .catch(async () => {
          throw await addressFailure(target);
        })
        .finally(() => addressProjection.delete(target.group));
      addressProjection.set(target.group, update);
    }
    return update;
  }

  async function settleAddress(target: CameraTarget, configured: Sources) {
    const key = addressKey(target);
    const records = await recovery.load().catch(() => null);
    if (!records) return false;
    const entry = records[key];
    if (!entry) return true;
    const { group, did } = target;
    const recent = recoveryAttempts.get(key);
    if (recent?.running) return recent.running;
    if (
      busy.has(group) ||
      controls.has(group) ||
      addressProjection.has(group) ||
      liveFor(did, configured) ||
      performance.now() < (recent?.retryAt ?? 0)
    )
      return false;
    const attempt = {
      running: (async () => {
        if (await addresses.issue()) return false;
        const selected = (await addresses.get(target)) ?? target.host;
        if (!(await reconcileAddress(entry, target, selected, configured, streams, updateSource))) return false;
        await recovery.finish(key);
        return true;
      })()
        .catch(() => false)
        .then(restored => {
          if (restored) recoveryAttempts.delete(key);
          else recoveryAttempts.set(key, { retryAt: performance.now() + 5000 });
          return restored;
        }),
    };
    recoveryAttempts.set(key, attempt);
    return attempt.running;
  }

  async function addressFailure(target: CameraTarget) {
    const records = await recovery.load().catch(() => null);
    return !records || records[addressKey(target)]
      ? new DeviceError('addressRecoveryPending', 503)
      : new DeviceError('addressLookupFailed');
  }

  return {
    addresses,
    recovery,
    attempts: addressAttempts,
    projecting: (group: string) => addressProjection.has(group),
    prepareTarget,
    relocate,
    locate,
    projectAddress,
    settleAddress,
  };
}

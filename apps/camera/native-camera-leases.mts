import { DeviceError, nativeReleaseMs } from './device-protocol.mts';

export interface NativeSessionOwner {
  owner: string;
  review?: boolean;
  ticket?: string | null | undefined;
  id?: string;
  tab?: string | null | undefined;
}
interface NativeLease {
  readonly session?: NativeSessionOwner;
  readonly signal: AbortSignal;
  readonly released: Promise<void>;
  release: () => void;
}

// A release means the physical worker has exited, not that its requester has
// gone away. A stale cleanup callback can never delete a replacement lease.
export function nativeCameraLeases() {
  const active = new Map<string, NativeLease>();
  function reserve(group: string, signal: AbortSignal, session?: NativeSessionOwner) {
    signal.throwIfAborted();
    if (active.has(group)) throw new DeviceError('cameraInUse', 409);
    let resolve!: () => void;
    const released = new Promise<void>(done => {
      resolve = done;
    });
    const lease: NativeLease = {
      signal,
      released,
      ...(session && { session }),
      release() {
        if (active.get(group) !== lease) return;
        active.delete(group);
        resolve();
      },
    };
    active.set(group, lease);
    return lease;
  }

  async function acquire(
    group: string,
    signal: AbortSignal,
    session: NativeSessionOwner | undefined,
    closing: () => boolean,
    beforeReserve: () => void,
  ) {
    const started = performance.now();
    const deadline = started + nativeReleaseMs;
    let other: NativeLease | undefined;
    while ((other = active.get(group))) {
      signal.throwIfAborted();
      let until = deadline;
      let conflict = 'cameraBusy';
      if (other.session && !other.signal.aborted && !closing()) {
        conflict = other.session.review ? 'archiveInUse' : 'cameraInUse';
        if (session?.owner !== other.session.owner) {
          // A page that was just closed or reloaded may still be on its way out
          // when its replacement asks for the same camera.
          if (!session?.review && !other.session.review) throw new DeviceError(conflict, 409);
          until = started + 850;
        }
      }
      const remaining = until - performance.now();
      if (remaining <= 0) throw new DeviceError(conflict, 409);
      await waitRelease(other.released, remaining, signal);
    }
    signal.throwIfAborted();
    // Ticket/power checks and lease acquisition form one synchronous turn.
    beforeReserve();
    return reserve(group, signal, session);
  }
  return {
    reserve,
    acquire,
    get: (group: string) => active.get(group),
    has: (group: string) => active.has(group),
    get size() {
      return active.size;
    },
  };
}

function waitRelease(released: Promise<void>, duration: number, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = (result: boolean) => {
      cleanup();
      resolve(result);
    };
    const cancel = () => {
      cleanup();
      reject(signal.reason);
    };
    const timer = setTimeout(() => finish(false), duration).unref();
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    };
    signal.addEventListener('abort', cancel, { once: true });
    void released.then(
      () => finish(!signal.aborted),
      error => {
        cleanup();
        reject(error);
      },
    );
  });
}

export async function waitForNativeRelease(
  active: Pick<NativeLease, 'released'> | undefined,
  sameLiveTab: boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!active) return true;
  if (!sameLiveTab) return false;
  try {
    return await waitRelease(active.released, nativeReleaseMs, signal);
  } catch (error) {
    if (signal.aborted) return false;
    throw error;
  }
}

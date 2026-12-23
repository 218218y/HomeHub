import { createHmac } from 'node:crypto';
import { DeviceError } from './device-protocol.mts';
import { recordingCatalogRefresh } from './recording-catalog-refresh.mts';
import { recordingIndexKey } from './recording-catalog-service.mts';
import type { CatalogIdentity } from './recording-catalog-service.mts';
import { boundedCameraWork } from './bounded-camera-work.mts';

interface EventTarget extends CatalogIdentity {
  recordings?: boolean;
  missing?: boolean;
}
interface ImageIdentity {
  fileId: string;
  storeId: string;
}
type EventKind = 'person' | 'motion' | 'unknown';
interface NativeEvent {
  atMs: number;
  kind: EventKind;
  image?: ImageIdentity;
}
interface PublicEvent {
  atMs: number;
  kind: EventKind;
  imageRef?: string;
}
interface EventResult {
  partial: boolean;
  scope: 'device' | 'lens';
  checkedAt: number;
  events: PublicEvent[];
}
interface ImageReference {
  scope: string;
  image: ImageIdentity;
  expires: number;
}
interface EventOptions<T> {
  secret: Buffer;
  currentRevision: () => Promise<string | undefined>;
  runTool: (
    target: T,
    operation: 'cameraEvents' | 'cameraEventImage',
    extra: { eventWindow: { beginMs: number; endMs: number } } | { eventImage: ImageIdentity },
    signal: AbortSignal,
  ) => Promise<Buffer>;
  now?: () => number;
}

const invalid = () => new DeviceError('cameraEventsUnavailable', 502);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function imageIdentity(value: unknown): ImageIdentity | undefined {
  if (
    !object(value) ||
    typeof value.fileId !== 'string' ||
    !value.fileId ||
    value.fileId.length > 128 ||
    typeof value.storeId !== 'string' ||
    !value.storeId ||
    value.storeId.length > 2048
  )
    return undefined;
  return { fileId: value.fileId, storeId: value.storeId };
}
function decodeEvents(bytes: Buffer, beginMs: number, endMs: number) {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }
  if (!object(value) || !Array.isArray(value.events) || value.events.length > 300 || typeof value.partial !== 'boolean')
    throw invalid();
  const events: NativeEvent[] = [];
  for (const item of value.events as unknown[]) {
    if (
      !object(item) ||
      typeof item.atMs !== 'number' ||
      !Number.isSafeInteger(item.atMs) ||
      item.atMs < beginMs ||
      item.atMs >= endMs ||
      (item.kind !== 'person' && item.kind !== 'motion' && item.kind !== 'unknown')
    )
      throw invalid();
    const image = imageIdentity(item.image);
    events.push({ atMs: item.atMs, kind: item.kind, ...(image && { image }) });
  }
  return { partial: value.partial, events };
}

export function createCameraEvents<T extends EventTarget>({
  secret,
  currentRevision,
  runTool,
  now = Date.now,
}: EventOptions<T>) {
  const eventCache = new Map<string, { data: EventResult; expires: number }>();
  const refs = new Map<string, ImageReference>();
  const images = new Map<string, Buffer>();
  const eventRefresh = recordingCatalogRefresh<EventResult>({
    now,
    maxRetry: 90000,
    capacity: 100,
    activeCapacity: 26,
  });
  const imageRefresh = recordingCatalogRefresh<Buffer>({
    now,
    retryAfter: 10000,
    maxRetry: 60000,
    capacity: 512,
    activeCapacity: 26,
  });
  // Several timelines may ask at once. Let them wait for a turn instead of
  // failing, which left a timeline without markers until its next retry.
  const eventPool = boundedCameraWork(2, 24);
  const imagePool = boundedCameraWork(2, 24);
  let imageBytes = 0;
  let closed = false;
  let closing: Promise<void> | undefined;
  const imageRefTTL = 15 * 60 * 1000;
  const imageCacheLimit = 16 * 1024 * 1024;

  function available(signal: AbortSignal) {
    signal.throwIfAborted();
    if (closed) throw new DeviceError('cameraUnavailable', 503);
  }
  async function validateRevision(revision: string, signal: AbortSignal) {
    if ((await currentRevision()) !== revision) throw new DeviceError('sessionExpired', 410);
    available(signal);
  }
  function register(scope: string, image: ImageIdentity, time: number) {
    const ref = createHmac('sha256', secret)
      .update(JSON.stringify([scope, image.fileId, image.storeId]))
      .digest('hex');
    refs.delete(ref);
    refs.set(ref, { scope, image, expires: time + imageRefTTL });
    while (refs.size > 30000) {
      const oldest = refs.keys().next().value;
      if (oldest === undefined) break;
      refs.delete(oldest);
    }
    return ref;
  }
  function supported(target: T | null | undefined, revision: string | undefined): asserts target is T {
    if (!target?.recordings || target.missing || !revision) throw new DeviceError('unsupported', 404);
  }
  function fallback(error: unknown): never {
    throw error ?? invalid();
  }

  async function events(target: T | null | undefined, revision: string, params: URLSearchParams, signal: AbortSignal) {
    available(signal);
    supported(target, revision);
    if (params.size !== 2 || !/^\d{13}$/.test(params.get('begin') ?? '') || !/^\d{13}$/.test(params.get('end') ?? '')) {
      throw new DeviceError('invalidRequest', 400);
    }
    const beginMs = Number(params.get('begin')),
      endMs = Number(params.get('end'));
    if (endMs <= beginMs || endMs - beginMs > 90000000 || endMs > now() + 1000)
      throw new DeviceError('invalidRequest', 400);
    const scope = recordingIndexKey(target, revision);
    const key = JSON.stringify([scope, beginMs, endMs]);
    const existing = eventCache.get(key);
    if (existing && now() < existing.expires) {
      await validateRevision(revision, signal);
      return existing.data;
    }
    const value = await eventRefresh.refresh(key, signal, {
      cancelWhenUnobserved: true,
      fallback,
      async read(workerSignal) {
        const data = await eventPool.run(workerSignal, async () => {
          await validateRevision(revision, workerSignal);
          return decodeEvents(
            await runTool(target, 'cameraEvents', { eventWindow: { beginMs, endMs } }, workerSignal),
            beginMs,
            endMs,
          );
        });
        await validateRevision(revision, workerSignal);
        const checkedAt = now();
        const value: EventResult = {
          partial: data.partial,
          scope: target.model === 'mxiang.camera.c500os' ? 'device' : 'lens',
          checkedAt,
          events: data.events.map(({ atMs, kind, image }) => ({
            atMs,
            kind,
            ...(image && { imageRef: register(scope, image, checkedAt) }),
          })),
        };
        eventCache.set(key, { data: value, expires: checkedAt + (data.partial ? 15000 : 120000) });
        if (eventCache.size > 100) {
          const oldest = eventCache.keys().next().value;
          if (oldest !== undefined) eventCache.delete(oldest);
        }
        return { value, partial: data.partial };
      },
    });
    await validateRevision(revision, signal);
    return value;
  }

  async function image(target: T | null | undefined, revision: string, params: URLSearchParams, signal: AbortSignal) {
    available(signal);
    supported(target, revision);
    const ref = params.get('ref') ?? '';
    if (params.size !== 1 || !/^[a-f0-9]{64}$/.test(ref)) throw new DeviceError('invalidRequest', 400);
    const scope = recordingIndexKey(target, revision);
    function reference() {
      const entry = refs.get(ref);
      if (!entry || entry.scope !== scope || entry.expires <= now()) throw new DeviceError('sessionExpired', 410);
      return entry;
    }
    reference();
    const cached = images.get(ref);
    if (cached) {
      await validateRevision(revision, signal);
      reference();
      // Another reader may have evicted this entry during validation.
      // Returning the already-held bytes is fine, but do not resurrect it.
      if (images.get(ref) !== cached) return cached;
      images.delete(ref);
      images.set(ref, cached);
      return cached;
    }
    const value = await imageRefresh.refresh(ref, signal, {
      cancelWhenUnobserved: true,
      fallback,
      async read(workerSignal) {
        const deadline = AbortSignal.any([workerSignal, AbortSignal.timeout(25000)]);
        return imagePool.run(deadline, async () => {
          await validateRevision(revision, deadline);
          const entry = reference();
          const bytes = await runTool(target, 'cameraEventImage', { eventImage: entry.image }, deadline);
          deadline.throwIfAborted();
          if (
            bytes.length < 4 ||
            bytes.length > 2 * 1024 * 1024 ||
            bytes[0] !== 255 ||
            bytes[1] !== 216 ||
            bytes.at(-2) !== 255 ||
            bytes.at(-1) !== 217
          )
            throw invalid();
          await validateRevision(revision, deadline);
          reference();
          imageBytes -= images.get(ref)?.length ?? 0;
          images.set(ref, bytes);
          imageBytes += bytes.length;
          while (imageBytes > imageCacheLimit || images.size > 256) {
            const oldest = images.keys().next().value;
            if (oldest === undefined) break;
            imageBytes -= images.get(oldest)?.length ?? 0;
            images.delete(oldest);
          }
          return { value: bytes, partial: false };
        });
      },
    });
    await validateRevision(revision, signal);
    reference();
    return value;
  }

  function close() {
    if (!closing) {
      closed = true;
      closing = Promise.all([eventRefresh.close(), imageRefresh.close()]).then(() => {
        eventCache.clear();
        refs.clear();
        images.clear();
        imageBytes = 0;
      });
    }
    return closing;
  }
  return {
    events,
    image,
    close,
    health: () => ({
      imageReaders: imagePool.active,
      imageWaiters: imagePool.waiting,
      imageBytes,
      eventEntries: eventCache.size,
      imageEntries: images.size,
      imageReferences: refs.size,
    }),
  };
}

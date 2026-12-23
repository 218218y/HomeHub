// Request primitives shared by the camera device routes: identity of a physical
// camera within this process, bounded JSON input and the ids a browser may send.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DeviceError } from './device-protocol.mts';

export const directions = new Set(['up', 'down', 'left', 'right']);
export const viewId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const groupKey = randomBytes(32);
export function channelAllowlist(value) {
  return value === undefined
    ? undefined
    : new Set(
        value
          .split(',')
          .map(id => id.trim())
          .filter(id => /^[a-f0-9]{24}$/.test(id)),
      );
}

export function nativeWindowAuthorized(header) {
  const token = process.env.CAMERA_ARCHIVE_LONG_NATIVE_TOKEN;
  return (
    typeof header === 'string' &&
    /^[a-f0-9]{64}$/.test(header) &&
    /^[a-f0-9]{64}$/.test(token ?? '') &&
    timingSafeEqual(Buffer.from(header), Buffer.from(token))
  );
}

// A motor step is rate limited per physical camera. The interval is measured on
// the monotonic clock: a wall-clock correction must neither block the pad nor open it.
export function motorStepGate({ now = () => performance.now(), interval = 220 } = {}) {
  const last = new Map();
  return {
    reserve(group) {
      const at = now();
      if (at - (last.get(group) ?? -Infinity) < interval) return false;
      last.set(group, at);
      return true;
    },
  };
}

export function targetFor(source) {
  if (!source) return null;
  const { did } = source;
  return {
    ...source,
    group: createHmac('sha256', groupKey).update(did).digest('hex').slice(0, 24),
    direct: supportsDirect(source),
  };
}

// Older verified device binaries used a single live/SD model allowlist.
export const supportsDirect = source => (source.direct ?? source.recordings) === true;

export async function input(req, limit = 1024) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new DeviceError('invalidRequest', 415);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new DeviceError('invalidRequest', 400);
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new DeviceError('invalidRequest', 400);
  }
}

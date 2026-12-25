import { DeviceError } from './device-protocol.mts';

const parameters = new Set(['view', 'stream', 'receipt', 'continuous', 'offset', 'speed']);
const flags = new Set(['stream', 'receipt', 'continuous']);

export function playbackOptions(query: URLSearchParams, duration: number) {
  for (const [name, value] of query) {
    if (!parameters.has(name) || query.getAll(name).length !== 1 || (flags.has(name) && value !== '1')) {
      throw new DeviceError('invalidRequest', 400);
    }
  }
  const framed = query.has('stream');
  const continuous = query.has('continuous');
  const receipt = query.has('receipt');
  const speedText = query.get('speed') ?? '1';
  const offsetText = query.get('offset') ?? '0';
  if (
    !/^(1|4|16)$/.test(speedText) ||
    !/^\d{1,6}$/.test(offsetText) ||
    Number(offsetText) >= duration * 1000 ||
    (!framed && (continuous || receipt || speedText !== '1'))
  ) {
    throw new DeviceError('invalidRequest', 400);
  }
  return { continuous, framed, receipt, speed: Number(speedText), offset: Number(offsetText) };
}

// Keep the HTTP/session policy aligned with archiveReadSpeed in the Go worker.
// The isolated native scan is intentionally excluded: it really sends 4× to
// the camera and its sampled source cannot be treated as ordinary 1× media.
export function archiveReadPolicy(model: string, speed: number, scanFour = false) {
  const clientRate = model === 'isa.camera.hlc7' && !scanFour;
  return { clientRate, readSpeed: clientRate ? 1 : speed };
}

// The longest run of files one read may cover, in recorded seconds. A scan uses
// them faster, so its window is longer and a join is as rare as at full rate.
// Keep it aligned with playbackWindow in the Go worker and with the page.
export const archiveWindowSeconds = (speed: number) => (speed === 16 ? 3600 : speed === 4 ? 900 : 300);

interface SessionIdentity {
  id: string;
  owner: string;
  closing: boolean;
}

export function requireArchiveSession<T extends SessionIdentity>(
  current: T | undefined,
  expected: T | undefined,
  id: string,
  owner: string,
): T {
  if (
    current === undefined ||
    current !== expected ||
    current.closing ||
    current.id !== id ||
    current.owner !== owner
  ) {
    throw new DeviceError('sessionExpired', 410);
  }
  return current;
}

// The local go2rtc engine: whether it answers, its streams, and a changed camera address.
import type { EngineStreams } from './camera-addresses.mts';
import { DeviceError } from './device-protocol.mts';
import { engine } from './server-profile.mts';

export async function fetchEngine(path: string, signal = AbortSignal.timeout(3000)) {
  const response = await fetch(engine + path, { signal, redirect: 'error' });
  if (!response.ok) throw new Error('go2rtc is unavailable');
  return response;
}

export async function readEngineStreams({ signal }: { signal?: AbortSignal } = {}): Promise<EngineStreams | null> {
  const deadline = AbortSignal.timeout(3000);
  try {
    const response = await fetchEngine('/api/streams', signal ? AbortSignal.any([deadline, signal]) : deadline);
    const list: Record<string, { consumers?: unknown; producers?: unknown }> = await response.json();
    if (
      !list ||
      typeof list !== 'object' ||
      Array.isArray(list) ||
      Object.values(list).some(
        stream =>
          !stream ||
          typeof stream !== 'object' ||
          Array.isArray(stream) ||
          (stream.consumers != null && !Array.isArray(stream.consumers)) ||
          (stream.producers != null &&
            (!Array.isArray(stream.producers) ||
              stream.producers.some(producer => !producer || typeof producer !== 'object' || Array.isArray(producer)))),
      )
    )
      throw new Error('Unexpected go2rtc catalog');
    return list as EngineStreams;
  } catch (error) {
    signal?.throwIfAborted();
    // The configured engine is local. A refused connection means there is no
    // listener; a timeout or bad response leaves producer ownership unknown.
    if ((error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') return null;
    throw new DeviceError('engineUnavailable', 503);
  }
}

export async function updateEngineSource(name: string, source: string) {
  const query = new URLSearchParams({ name, src: source });
  const response = await fetch(engine + '/api/streams?' + query, {
    method: 'PATCH',
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('go2rtc rejected a camera address update');
  await response.body?.cancel();
}

export async function engineInfo(signal?: AbortSignal): Promise<{ available: boolean; version: string | null }> {
  try {
    const { version } = await (await fetchEngine('/api', signal)).json();
    const known = /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.]+)?$/.test(version) ? String(version) : null;
    return { available: known !== null, version: known };
  } catch {
    return { available: false, version: null };
  }
}

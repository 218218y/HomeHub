import { addressKey, addressOverrides, privateAddress, type CameraSource } from './camera-persistence.mts';
export { addressKey, privateAddress } from './camera-persistence.mts';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';

// A lens as the validated YAML inventory describes it.
export interface ConfiguredSource extends CameraSource {
  lens: string;
  engineSource: string;
}

// A stream as the running engine reports it. Each producer has a url, and more fields while it is in use.
export interface EngineStream {
  producers?: { url: string }[];
  consumers?: unknown[];
}
export type EngineStreams = Partial<Record<string, EngineStream>>;
export type ReadStreams = () => Promise<EngineStreams>;
export type UpdateStream = (name: string, url: string) => Promise<unknown>;

interface Replacement {
  name: string;
  url: string;
  previous: string;
}

function sourceMatches(observed: URL, configured: URL) {
  if (observed.username === '***' && !observed.password) {
    configured.username = '***';
    configured.password = '';
  }
  return observed.href === configured.href;
}

// PATCH changes only the running engine. Read credentials and stream options
// from the validated YAML inventory because the engine masks userinfo on reads.
export function replacementSource(
  source: ConfiguredSource,
  stream: EngineStream | null | undefined,
  desired: string,
  known = source.host,
  rebind = false,
): { changed: false } | { changed: true; previous: string; url: string } | null {
  if (!source.singleSource || stream?.producers?.length !== 1 || !privateAddress(desired)) return null;
  try {
    const [producer] = stream.producers as [{ url: string }];
    const actual = new URL(producer.url);
    const configured = new URL(source.engineSource);
    const channel = configured.searchParams.get('channel');
    const lens = source.model === 'mxiang.camera.c500os' && channel === '2' ? '1' : '0';
    if (
      configured.protocol !== 'xiaomi:' ||
      !configured.username ||
      configured.username === '***' ||
      configured.hostname !== source.host ||
      configured.searchParams.get('did') !== source.did ||
      configured.searchParams.get('model') !== source.model ||
      lens !== source.lens ||
      ![source.host, known, desired].includes(actual.hostname)
    )
      return null;
    configured.hostname = actual.hostname;
    const previous = configured.href;
    if (!sourceMatches(actual, new URL(previous))) return null;
    if (!rebind && actual.hostname === desired) return { changed: false };
    if (stream.consumers?.length || Object.keys(producer).some(key => key !== 'url')) return null;
    configured.hostname = desired;
    return { changed: true, previous, url: configured.href };
  } catch {
    return null;
  }
}

export class CameraAddressRollbackError extends Error {
  readonly entries: Replacement[];

  constructor(entries: Replacement[], cause: unknown) {
    super('addressRecoveryPending', { cause });
    this.entries = entries;
  }
}

function producerMatches(stream: EngineStream | undefined, url: string) {
  if (stream?.producers?.length !== 1) return false;
  try {
    return sourceMatches(new URL(stream.producers[0]!.url), new URL(url));
  } catch {
    return false;
  }
}

export async function restoreCameraAddresses(entries: Replacement[], read: ReadStreams, update: UpdateStream) {
  const current = await read().catch(() => null);
  if (!current) return false;
  for (const entry of [...entries].reverse()) {
    const stream = current[entry.name];
    if (
      !stream?.consumers?.length &&
      !stream?.producers?.some(item => Object.keys(item).some(key => key !== 'url')) &&
      producerMatches(stream, entry.url) &&
      !producerMatches(stream, entry.previous)
    ) {
      // A transport failure can occur after the engine applies the mutation. The readback is authoritative.
      await update(entry.name, entry.previous).catch(() => {});
    }
  }
  const after = await read().catch(() => null);
  return Boolean(after && entries.every(entry => producerMatches(after[entry.name], entry.previous)));
}

export async function applyCameraAddress(
  configured: Map<string, ConfiguredSource>,
  streams: EngineStreams,
  target: CameraSource,
  host: string,
  known: string | undefined,
  update: UpdateStream,
  read: ReadStreams,
  persist?: () => Promise<unknown>,
  journal?: { begin: (channels: string[]) => Promise<unknown>; finish: () => Promise<unknown> },
  rebind = false,
) {
  const replacements: Replacement[] = [];
  const channels: string[] = [];
  for (const [name, source] of configured) {
    if (source.did !== target.did || source.model !== target.model) continue;
    if (source.host !== target.host || !source.singleSource)
      throw new Error('Cannot update all channels for this camera');
    const state = streams[name];
    const replacement = replacementSource(source, state, host, known, rebind);
    if (!replacement) throw new Error('Cannot update all channels for this camera');
    channels.push(name);
    if (replacement.changed) replacements.push({ name, url: replacement.url, previous: replacement.previous });
  }
  const attempted: Replacement[] = [];
  if (replacements.length) await journal?.begin(channels);
  try {
    for (const entry of replacements) {
      attempted.push(entry);
      await update(entry.name, entry.url);
    }
    if (attempted.length) {
      const actual = await read();
      if (!attempted.every(entry => producerMatches(actual[entry.name], entry.url)))
        throw new Error('Camera address was not verified');
    }
    await persist?.();
  } catch (error) {
    if (attempted.length && !(await restoreCameraAddresses(attempted, read, update)))
      throw new CameraAddressRollbackError(attempted, error);
    if (replacements.length) await journal?.finish();
    throw error;
  }
  if (replacements.length) await journal?.finish();
  return replacements.length > 0;
}

export function cameraAddresses(directory: URL) {
  const filename = new URL('camera-addresses.json', directory);
  async function load(): Promise<{ values?: Map<string, string>; issue?: string }> {
    try {
      return { values: addressOverrides(await readSettings(filename)) };
    } catch (error) {
      return { issue: error instanceof SyntaxError ? 'addressSettingsInvalid' : 'addressSettingsUnreadable' };
    }
  }
  const write = serialSettings();
  return {
    async get(source: CameraSource) {
      return (await load()).values?.get(addressKey(source));
    },
    async committed(source: CameraSource) {
      const { values, issue } = await load();
      return { host: values?.get(addressKey(source)), issue };
    },
    async issue() {
      return (await load()).issue ?? null;
    },
    save(source: CameraSource, host: string) {
      return write(async () => {
        const { values, issue } = await load();
        if (!values) throw new Error(issue);
        if (!privateAddress(host)) throw new Error('Invalid private camera address');
        const key = addressKey(source);
        if (host === source.host) values.delete(key);
        else values.set(key, host);
        await writeSettings(filename, Object.fromEntries(values));
      });
    },
  };
}

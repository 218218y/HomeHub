import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { isIPv4 } from 'node:net';

export function privateAddress(value) {
  if (!isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

function addressKey(source) {
  return createHash('sha256').update(JSON.stringify([source.did, source.model, source.host])).digest('hex');
}

// Change only the host. Keep the account, stream options and lens encoded in
// the source that go2rtc is actually using.
export function replacementSource(source, stream, desired, known = source.host) {
  if (!source.singleSource || stream?.producers?.length !== 1 || !privateAddress(desired)) return null;
  try {
    const url = new URL(stream.producers[0].url);
    const channel = url.searchParams.get('channel');
    const lens = source.model === 'mxiang.camera.c500os' && channel === '2' ? '1' : '0';
    if (url.protocol !== 'xiaomi:' || !url.username || url.searchParams.get('did') !== source.did ||
      url.searchParams.get('model') !== source.model || lens !== source.lens ||
      ![source.host, known, desired].includes(url.hostname)) return null;
    if (url.hostname === desired) return { changed: false };
    if (stream.consumers?.length) return null;
    url.hostname = desired;
    return { changed: true, url: url.href };
  } catch {
    return null;
  }
}

export class CameraAddressRollbackError extends Error {
  constructor(entries, cause) {
    super('addressRecoveryPending', { cause });
    this.entries = entries;
  }
}

function producerMatches(stream, url) {
  if (stream?.producers?.length !== 1) return false;
  try { return new URL(stream.producers[0].url).href === new URL(url).href; }
  catch { return false; }
}

export async function restoreCameraAddresses(entries, read, update) {
  const current = await read().catch(() => null);
  if (!current) return false;
  for (const entry of [...entries].reverse()) {
    const stream = current[entry.name];
    if (!stream?.consumers?.length && producerMatches(stream, entry.url) && !producerMatches(stream, entry.previous)) {
      // A transport failure can occur after the engine applies the mutation. The readback is authoritative.
      await update(entry.name, entry.previous).catch(() => {});
    }
  }
  const after = await read().catch(() => null);
  return Boolean(after && entries.every(entry => producerMatches(after[entry.name], entry.previous)));
}

export async function applyCameraAddress(configured, streams, target, host, known, update, read, persist) {
  const replacements = [];
  for (const [name, source] of configured) {
    if (source.did !== target.did || source.model !== target.model) continue;
    if (source.host !== target.host || !source.singleSource) throw new Error('Cannot update all channels for this camera');
    const state = streams[name];
    const replacement = replacementSource(source, state, host, known);
    if (!replacement) throw new Error('Cannot update all channels for this camera');
    if (replacement.changed) replacements.push({ name, url: replacement.url, previous: state.producers[0].url });
  }
  const attempted = [];
  try {
    for (const entry of replacements) {
      attempted.push(entry);
      await update(entry.name, entry.url);
    }
    if (attempted.length) {
      const actual = await read();
      if (!attempted.every(entry => producerMatches(actual[entry.name], entry.url))) throw new Error('Camera address was not verified');
    }
    await persist?.();
  } catch (error) {
    if (attempted.length && !await restoreCameraAddresses(attempted, read, update)) throw new CameraAddressRollbackError(attempted, error);
    throw error;
  }
  return replacements.length > 0;
}

export function cameraAddresses(directory) {
  const filename = new URL('camera-addresses.json', directory);
  async function load() {
    let text;
    try { text = await readFile(filename, 'utf8'); }
    catch (error) { return error.code === 'ENOENT' ? { values: new Map() } : { issue: 'addressSettingsUnreadable' }; }
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      const entries = Object.entries(data);
      if (entries.some(([key, host]) => !/^[0-9a-f]{64}$/.test(key) || !privateAddress(host))) throw new Error();
      return { values: new Map(entries) };
    } catch { return { issue: 'addressSettingsInvalid' }; }
  }
  let previous = Promise.resolve();
  return {
    async get(source) { return (await load()).values?.get(addressKey(source)); },
    async issue() { return (await load()).issue ?? null; },
    save(source, host) {
      const operation = previous.then(async () => {
        const { values, issue } = await load();
        if (issue) throw new Error(issue);
        if (!privateAddress(host)) throw new Error('Invalid private camera address');
        const key = addressKey(source);
        if (host === source.host) values.delete(key);
        else values.set(key, host);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = new URL('camera-addresses-' + randomUUID() + '.tmp', directory);
        try {
          const handle = await open(temporary, 'wx', 0o600);
          try { await handle.writeFile(JSON.stringify(Object.fromEntries(values))); await handle.sync(); }
          finally { await handle.close(); }
          await rename(temporary, filename);
        } finally {
          await unlink(temporary).catch(() => {});
        }
      });
      previous = operation.catch(() => {});
      return operation;
    },
  };
}

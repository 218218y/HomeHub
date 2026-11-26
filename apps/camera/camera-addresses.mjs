import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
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

export async function applyCameraAddress(configured, streams, target, host, known, update, persist) {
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
    await persist?.();
  } catch (error) {
    for (const entry of attempted.reverse()) await update(entry.name, entry.previous).catch(() => {});
    throw error;
  }
  return replacements.length > 0;
}

export function cameraAddresses(directory) {
  const filename = new URL('camera-addresses.json', directory);
  const loaded = readFile(filename, 'utf8').then(text => {
    const data = JSON.parse(text);
    return new Map(Object.entries(data).filter(([key, host]) => /^[0-9a-f]{64}$/.test(key) && privateAddress(host)));
  }).catch(() => new Map());
  let previous = Promise.resolve();
  return {
    async get(source) { return (await loaded).get(addressKey(source)); },
    save(source, host) {
      const operation = previous.then(async () => {
        const values = await loaded;
        const key = addressKey(source);
        const next = new Map(values);
        if (host === source.host) next.delete(key);
        else next.set(key, host);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = new URL('camera-addresses-' + randomUUID() + '.tmp', directory);
        try {
          await writeFile(temporary, JSON.stringify(Object.fromEntries(next)), { flag: 'wx', mode: 0o600 });
          await rename(temporary, filename);
        } finally {
          await unlink(temporary).catch(() => {});
        }
        if (host === source.host) values.delete(key);
        else values.set(key, host);
      });
      previous = operation.catch(() => {});
      return operation;
    },
  };
}

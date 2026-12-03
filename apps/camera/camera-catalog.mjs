import { createHash } from 'node:crypto';
import { readSettings, writeSettings } from './settings-file.mjs';

const validId = /^(?:device-)?[0-9a-f]{24}$/;
const validName = name => typeof name === 'string' && name.length > 0 && !/[\0\r\n]/.test(name);
const revisionOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

function readSnapshot(value, native) {
  if (!Array.isArray(value)) return null;
  const filtered = value.filter(row => row && validName(row.name) &&
    (!native || (validId.test(row.identity) && validId.test(row.layoutId) &&
      (row.label === undefined || validName(row.label)))));
  return filtered.length === value.length ? filtered : null;
}

export function cameraCatalog(directory, identify) {
  const file = new URL('camera-catalog-cache.json', directory);
  const initial = readSettings(file).catch(() => ({})).then(stored => ({
    engine: readSnapshot(stored.engine, false), native: readSnapshot(stored.native, true),
  }));
  let previous;

  async function update({ streams, identities, features }) {
    previous ??= await initial;
    const engine = streams ? Object.keys(streams).map(name => ({ name })) : previous.engine;
    let native = previous.native;
    if (identities) {
      const previousByName = new Map((previous.native ?? []).map(row => [row.name, row]));
      const occurrences = new Map();
      for (const key of identities.values()) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
      native = [...identities].map(([name, identity]) => ({
        name, identity, ...(features.get(name)?.displayName && { label: features.get(name).displayName }),
        layoutId: occurrences.get(identity) === 1 || previousByName.get(name)?.layoutId === identity ? identity : identify(name),
      }));
    }
    const next = { engine, native };
    if (revisionOf(next) !== revisionOf(previous)) {
      await writeSettings(file, next).catch(() => {});
      previous = next;
    }
    return present(next, streams, identities, features);
  }

  function present(next, streams, identities, features) {
    const { engine, native } = next;
    const state = (live, snapshot) => live ? snapshot.length ? 'fresh' : 'empty' : snapshot ? 'stale' : 'unavailable';
    const sources = { go2rtc: state(streams, engine), xiaomi: state(identities, native) };
    const nativeByName = new Map((native ?? []).map(row => [row.name, row]));
    const engineNames = new Set((engine ?? []).map(row => row.name));
    const names = new Set([...engineNames, ...nativeByName.keys()]);
    const cameras = new Map([...names].map(name => {
      const id = identify(name);
      return [id, { name, label: nativeByName.get(name)?.label, engineConfigured: engine ? engineNames.has(name) : undefined,
        stream: streams && Object.hasOwn(streams, name) ? streams[name] : null,
        membership: [...(engineNames.has(name) ? ['go2rtc'] : []), ...(nativeByName.has(name) ? ['xiaomi'] : [])],
        features: identities ? features.get(name) : undefined, layoutId: nativeByName.get(name)?.layoutId ?? id }];
    }));
    return { cameras, revision: revisionOf({ next, sources }), sources,
      go2rtcAvailable: Boolean(streams), inventoryAvailable: Boolean(identities) };
  }

  return { update, async cached() { return present(previous ?? await initial); } };
}

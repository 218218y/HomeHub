import { createHash } from 'node:crypto';
import type { EngineStreams } from './camera-addresses.mts';
import { readSettings, writeSettings } from './settings-file.mts';

const validId = /^(?:device-)?[0-9a-f]{24}$/;
const validName = (name: unknown): name is string =>
  typeof name === 'string' && name.length > 0 && !/[\0\r\n]/.test(name);
const revisionOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

interface EngineRow {
  name: string;
}
interface NativeRow extends EngineRow {
  identity: string;
  layoutId: string;
  label?: string;
}
interface Snapshot {
  engine: EngineRow[] | null;
  native: NativeRow[] | null;
}
interface Features {
  displayName?: string;
  go2rtcRecording?: boolean;
}
interface Observed {
  streams?: EngineStreams | null;
  identities?: Map<string, string> | null;
  features: Map<string, Features>;
}

function readSnapshot(value: unknown, native: false): EngineRow[] | null;
function readSnapshot(value: unknown, native: true): NativeRow[] | null;
function readSnapshot(value: unknown, native: boolean) {
  if (!Array.isArray(value)) return null;
  const names = new Set<string>(),
    layouts = new Set<string>(),
    result: (EngineRow | NativeRow)[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validName(row.name) || names.has(row.name))
      return null;
    names.add(row.name);
    if (!native) {
      result.push({ name: row.name });
      continue;
    }
    if (
      typeof row.identity !== 'string' ||
      !validId.test(row.identity) ||
      typeof row.layoutId !== 'string' ||
      !validId.test(row.layoutId) ||
      layouts.has(row.layoutId) ||
      (row.label !== undefined && !validName(row.label))
    )
      return null;
    layouts.add(row.layoutId);
    // Cache is derived presentation data. Never carry unknown fields forward.
    result.push({
      name: row.name,
      identity: row.identity,
      layoutId: row.layoutId,
      ...(row.label !== undefined && { label: row.label }),
    });
  }
  return result;
}

export function cameraCatalog(directory: URL, identify: (name: string) => string) {
  const file = new URL('camera-catalog-cache.json', directory);
  const initial = readSettings(file)
    .catch((): Record<string, unknown> => ({}))
    .then((stored): Snapshot => ({
      engine: readSnapshot(stored.engine, false),
      native: readSnapshot(stored.native, true),
    }));
  let previous: Snapshot | undefined;

  async function update({ streams, identities, features }: Observed) {
    previous ??= await initial;
    const engine = streams ? Object.keys(streams).map(name => ({ name })) : previous.engine;
    let native = previous.native;
    if (identities) {
      const previousByName = new Map((previous.native ?? []).map(row => [row.name, row]));
      const occurrences = new Map<string, number>();
      for (const key of identities.values()) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
      native = [...identities].map(([name, identity]) => ({
        name,
        identity,
        ...(features.get(name)?.displayName && { label: features.get(name)!.displayName! }),
        layoutId:
          occurrences.get(identity) === 1 || previousByName.get(name)?.layoutId === identity
            ? identity
            : identify(name),
      }));
    }
    const next: Snapshot = { engine, native };
    if (revisionOf(next) !== revisionOf(previous)) {
      await writeSettings(file, next).catch(() => {});
      previous = next;
    }
    return present(next, { streams, identities, features });
  }

  function present(
    next: Snapshot,
    { streams, identities, features }: { [K in keyof Observed]?: Observed[K] | undefined } = {},
  ) {
    const { engine, native } = next;
    const state = (live: unknown, snapshot: unknown[] | null) =>
      live ? (snapshot!.length ? 'fresh' : 'empty') : snapshot ? 'stale' : 'unavailable';
    const sources = { go2rtc: state(streams, engine), xiaomi: state(identities, native) };
    const nativeByName = new Map((native ?? []).map(row => [row.name, row]));
    const engineNames = new Set((engine ?? []).map(row => row.name));
    const names = new Set([...engineNames, ...nativeByName.keys()]);
    const cameras = new Map(
      [...names].map(name => {
        const id = identify(name);
        return [
          id,
          {
            name,
            label: nativeByName.get(name)?.label,
            engineConfigured: engine ? engineNames.has(name) : undefined,
            stream: streams && Object.hasOwn(streams, name) ? streams[name] : null,
            membership: [...(engineNames.has(name) ? ['go2rtc'] : []), ...(nativeByName.has(name) ? ['xiaomi'] : [])],
            features: identities ? features!.get(name) : undefined,
            layoutId: nativeByName.get(name)?.layoutId ?? id,
          },
        ];
      }),
    );
    return {
      cameras,
      revision: revisionOf({ next, sources }),
      sources,
      go2rtcAvailable: Boolean(streams),
      inventoryAvailable: Boolean(identities),
    };
  }

  return {
    update,
    async cached() {
      return present(previous ?? (await initial));
    },
  };
}

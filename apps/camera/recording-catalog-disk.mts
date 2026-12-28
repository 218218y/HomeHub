import { open } from 'node:fs/promises';
import { writeAtomicJson } from './atomic-json.mts';
import { catalogEntries, catalogRetention, recordingCatalog } from './recording-catalog.mts';

type Index = NonNullable<ReturnType<ReturnType<typeof recordingCatalog>['get']>>;
interface Snapshot {
  key: string;
  checkedAt: number;
  clips: Index['ordered'];
  partial: boolean;
}

const fileLimit = 8 * 1024 * 1024;
const capacity = 16;
const partialRetention = 5 * 60 * 1000;
const keyPattern = /^[0-9a-f]{64}$/;

async function readSnapshotFile(location: URL) {
  const file = await open(location, 'r');
  try {
    const { size } = await file.stat();
    if (!size || size > fileLimit) return;
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length === size) return JSON.parse(bytes.toString('utf8', 0, length));
  } finally {
    await file.close();
  }
}

export function recordingCatalogDisk(location: URL, now = Date.now) {
  const snapshots = new Map<string, Snapshot>();
  const views = recordingCatalog({ capacity, lifetime: catalogRetention, now });
  let loaded: Promise<void> | undefined;
  let writes = Promise.resolve();
  let pending = false;
  const usable = (time: number, partial: boolean) =>
    Number.isSafeInteger(time) &&
    time > 0 &&
    time <= now() &&
    now() - time < (partial ? partialRetention : catalogRetention);

  function load() {
    return (loaded ??= readSnapshotFile(location)
      .then(document => {
        if (
          ![1, 2].includes(document?.version) ||
          !Array.isArray(document.snapshots) ||
          document.snapshots.length > capacity
        )
          return;
        for (const entry of document.snapshots) {
          const partial = document.version === 2 ? entry?.partial : false;
          if (
            typeof entry?.key !== 'string' ||
            !keyPattern.test(entry.key) ||
            typeof partial !== 'boolean' ||
            !usable(entry.checkedAt, partial)
          )
            continue;
          try {
            const { clips } = catalogEntries({ clips: entry.clips, partial });
            snapshots.set(entry.key, { key: entry.key, checkedAt: entry.checkedAt, clips, partial });
          } catch {
            /* A malformed entry cannot be reused. */
          }
        }
      })
      .catch(() => {}));
  }

  function persist() {
    if (pending) return;
    pending = true;
    writes = writes
      .then(async () => {
        pending = false;
        const ordered = [...snapshots.values()]
          .filter(item => usable(item.checkedAt, item.partial))
          .reverse()
          .slice(0, capacity);
        let bytes = 128;
        const bounded = [];
        for (const item of ordered) {
          bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
          if (bytes > fileLimit) break;
          bounded.push(item);
        }
        snapshots.clear();
        for (const item of bounded.reverse()) snapshots.set(item.key, item);
        await writeAtomicJson(location, { version: 2, snapshots: bounded });
      })
      .catch(() => {});
  }

  return {
    async forget(keys: readonly string[]) {
      await load();
      for (const key of keys) {
        snapshots.delete(key);
        views.forget(key);
      }
      persist();
      await writes;
    },
    async get(key: string) {
      await load();
      const saved = snapshots.get(key);
      if (!saved || !usable(saved.checkedAt, saved.partial)) return;
      const view = views.get(key);
      if (view?.verifiedAt === saved.checkedAt) return view;
      return views.replace(key, { clips: saved.clips, partial: saved.partial }, saved.checkedAt);
    },
    remember(key: string, index: Index) {
      if (index.stale || !keyPattern.test(key) || !usable(index.verifiedAt, index.partial)) return;
      const entry = { key, checkedAt: index.verifiedAt, clips: index.ordered, partial: index.partial };
      const changed = load().then(() => {
        const current = snapshots.get(key);
        if (entry.partial && current && !current.partial && usable(current.checkedAt, false)) return;
        snapshots.delete(key);
        snapshots.set(key, entry);
        if (snapshots.size > capacity) snapshots.delete(snapshots.keys().next().value!);
        persist();
      });
      return changed.then(() => writes);
    },
    async drain() {
      await loaded;
      await writes;
    },
  };
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { decodeOptionalView } from '../../../../packages/api-contracts/decode';
import { ApiError, mapPreferencePath, read, saveMapPreference } from '../api';
import { defaultView, readView, sameGeometry, validView, viewKeys, type View } from './savedView';

type Input = {
  deviceId: string;
  mapId: string;
  /** The map that is loaded; its view is saved for every browser of the home. */
  loadedMap?: string;
  demo: boolean;
  readOnly: boolean;
  csrf?: string;
};
type Write = {
  path: string;
  view: View;
  csrf: string;
  key: string;
  token: string;
  timer: ReturnType<typeof setTimeout>;
};

// Browser storage is optional: the map works, and the service still keeps the view.
function storage<T>(access: (store: Storage) => T): T | undefined {
  try {
    return access(localStorage);
  } catch {
    return undefined;
  }
}
const pendingKey = (key: string) => key + '.pending';

/**
 * Zoom, angle and position of one map: at once in this browser, and then in the service for the
 * others. A newer view from another browser is offered, never applied over the one on screen.
 */
export function useSavedView({ deviceId, mapId, loadedMap, demo, readOnly, csrf }: Input) {
  const { current: key, legacy } = viewKeys(deviceId, mapId);
  const path = !demo && !readOnly && loadedMap && csrf ? mapPreferencePath(deviceId, loadedMap) : undefined;
  const [loadedPath, setLoadedPath] = useState<string>();
  const cached = useMemo(() => (readOnly ? defaultView : readView(key, legacy)), [key, legacy, readOnly]);
  const [saved, setSaved] = useState(() => ({ key, value: cached }));
  const view = saved.key === key ? saved.value : cached;
  useLayoutEffect(() => {
    setSaved(current => (current.key === key ? current : { key, value: cached }));
  }, [key, cached]);
  const changes = useRef(0);
  const lastChange = useRef(0);
  const [newerViews, setNewerViews] = useState(() => new Map<string, { value: View; conflict: boolean }>());
  const offer = (target: string, value: View, conflict: boolean) =>
    setNewerViews(current => new Map(current).set(target, { value, conflict }));
  const noteChange = (at: number | undefined) => {
    lastChange.current = Math.max(lastChange.current, at ?? 0);
  };
  const writer = useViewWriter((target, newer) => {
    noteChange(newer.changedAt);
    offer(target, newer, true);
  });

  useEffect(() => {
    if (!path) {
      setLoadedPath(undefined);
      return;
    }
    const controller = new AbortController();
    const version = changes.current;
    if (csrf && writer.resume({ path, key, view, csrf })) setLoadedPath(path);
    else
      read(
        path,
        decodeOptionalView,
        'GET',
        undefined,
        undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]),
      )
        .then(remote => {
          if (
            !validView(remote) ||
            controller.signal.aborted ||
            version !== changes.current ||
            (remote.changedAt ?? 0) < (view.changedAt ?? 0)
          )
            return;
          if (view.changedAt === undefined) setSaved({ key, value: remote });
          else if (!sameGeometry(remote, view)) offer(key, remote, false);
          noteChange(remote.changedAt);
          storage(store => {
            if (!store.getItem(pendingKey(key))) store.setItem(key, JSON.stringify(remote));
          });
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) setLoadedPath(path);
        });
    const flush = () => writer.flush(path);
    window.addEventListener('pagehide', flush);
    return () => {
      controller.abort();
      window.removeEventListener('pagehide', flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- The saved view is read once for a map; later edits are sent by update.
  }, [key, path]);

  function dismissNewer() {
    setNewerViews(current => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }
  /** `persist: false` only shows the view, as during a gesture. A `retry` keeps the time of the change. */
  function update(next: View, persist = true, retry = false) {
    changes.current++;
    if (persist && path && (!retry || next.changedAt === undefined)) {
      lastChange.current = Math.max(
        lastChange.current + 1,
        Math.floor((performance.timeOrigin + performance.now()) * 1000),
      );
      next = { ...next, changedAt: lastChange.current };
    }
    if (persist && path) {
      dismissNewer();
      writer.announce(key);
    }
    setSaved({ key, value: next });
    if (!persist || readOnly) return;
    storage(store => store.setItem(key, JSON.stringify(next)));
    if (path && csrf) writer.schedule({ path, key, view: next, csrf });
  }
  return {
    view,
    /** The service's view may still replace this one, so the map is not drawn yet. */
    pending: path !== undefined && path !== loadedPath && view.changedAt === undefined,
    update,
    /** The person touched the map: an answer still on its way must not move it. */
    touch() {
      changes.current++;
    },
    reset() {
      update(defaultView);
      if (!readOnly) storage(store => store.removeItem(legacy));
    },
    newer: newerViews.get(key),
    dismissNewer,
    saving: writer.savingKey === key,
    failure: writer.failure?.key === key ? writer.failure : undefined,
  };
}

export type SavedView = ReturnType<typeof useSavedView>;

// Sends the newest view of a map half a second after the last change, one request at a time. A
// token beside the stored view marks it as unsent, so a closed page sends it when it opens again.
function useViewWriter(onNewer: (key: string, newer: View) => void) {
  const tokens = useRef(new Map<string, string>());
  const waiting = useRef<Write>(null);
  const queue = useRef(Promise.resolve());
  const [savingKey, setSavingKey] = useState<string>();
  const [failure, setFailure] = useState<{ key: string; status?: number }>();

  async function send(write: Write) {
    const superseded = () => tokens.current.get(write.key) !== write.token;
    const finished = () => setSavingKey(current => (current === write.key ? undefined : current));
    try {
      const newer = await saveMapPreference(write.path, write.view, write.csrf);
      if (superseded()) return;
      tokens.current.delete(write.key);
      storage(store => {
        if (store.getItem(pendingKey(write.key)) !== write.token) return;
        store.removeItem(pendingKey(write.key));
        if (newer) store.setItem(write.key, JSON.stringify(newer));
      });
      if (newer) onNewer(write.key, newer);
      finished();
      setFailure(current => (current?.key === write.key ? undefined : current));
    } catch (error) {
      if (superseded()) return;
      finished();
      setFailure({ key: write.key, status: error instanceof ApiError ? error.status : undefined });
    }
  }
  function flush(path?: string) {
    const write = waiting.current;
    if (!write || write.path !== path) return;
    clearTimeout(write.timer);
    waiting.current = null;
    queue.current = queue.current.then(() => send(write));
  }
  function hold(write: Omit<Write, 'timer'>, delay: number) {
    tokens.current.set(write.key, write.token);
    waiting.current = { ...write, timer: setTimeout(() => flush(write.path), delay) };
  }
  return {
    savingKey,
    failure,
    flush,
    announce(key: string) {
      setFailure(current => (current?.key === key ? undefined : current));
      setSavingKey(key);
    },
    schedule(write: Omit<Write, 'timer' | 'token'>) {
      if (waiting.current?.path !== write.path) flush(waiting.current?.path);
      else clearTimeout(waiting.current.timer);
      const token = crypto.randomUUID();
      storage(store => store.setItem(pendingKey(write.key), token));
      hold({ ...write, token }, 500);
    },
    /** Sends a view that an earlier visit did not finish saving. */
    resume(write: Omit<Write, 'timer' | 'token'>) {
      const token =
        tokens.current.get(write.key) ?? storage(store => store.getItem(pendingKey(write.key))) ?? undefined;
      if (!token) return false;
      hold({ ...write, token }, 0);
      return true;
    },
  };
}

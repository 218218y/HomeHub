// What the camera tiles of one home page share: a camera with two lenses is one connection, one timeline lies open at a
// time, and the lists of recordings are read one after another.
import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import { settledMs, type Warmup } from '../../apps/camera/public/catalog-warmup.js';
import type { bindCardReview } from '../../apps/camera/public/camera-card-review.js';

export type CardReview = ReturnType<typeof bindCardReview>;
type Tile = {
  /** The camera is needed for something else. With `resume` the picture returns when the camera is free again. */
  stop: (group: string, resume: boolean) => unknown;
  refresh: (group: string) => unknown;
};

export function createCameraGroups() {
  const locks = new Set<string>();
  const listeners = new Set<() => void>();
  const tiles = new Set<Tile>();
  /** The timelines that are open, each with the way to close it. */
  const reviews = new Map<CardReview, () => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    lists: listReader(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register(tile: Tile) {
      tiles.add(tile);
      return () => {
        tiles.delete(tile);
      };
    },
    blocked(group?: string) {
      return !!group && locks.has(group);
    },
    claim(group: string) {
      if (locks.has(group)) return;
      locks.add(group);
      notify();
      return () => {
        for (const tile of tiles) tile.refresh(group);
        locks.delete(group);
        notify();
      };
    },
    stop(group: string, resume = false) {
      for (const tile of tiles) tile.stop(group, resume);
    },
    /** A timeline that only lies over a live picture gives its place to the next one, unless its list is being read. */
    openReview(review: CardReview, close: () => void) {
      for (const [open, end] of [...reviews]) if (open !== review && !open.engaged && !open.loading) end();
      reviews.set(review, close);
    },
    closedReview(review: CardReview) {
      reviews.delete(review);
    },
    /** Only one lens of a camera can show a recording. */
    leaveRecording(group: string, except: CardReview | undefined) {
      for (const [open, end] of [...reviews]) if (open !== except && open.group === group) end();
    },
  };
}
export type CameraGroups = ReturnType<typeof createCameraGroups>;

/** Joins a tile to the other tiles of its camera. Tells whether the camera is taken for something else. */
export function useCameraGroup(
  groups: CameraGroups,
  group: string | undefined,
  { stop, refresh }: { stop: (resume: boolean) => void; refresh: () => void },
) {
  const stopped = useEffectEvent(stop);
  const refreshed = useEffectEvent(refresh);
  useEffect(
    () =>
      groups.register({
        stop: (of, resume) => of === group && stopped(resume),
        refresh: of => of === group && refreshed(),
      }),
    [groups, group],
  );
  return useSyncExternalStore(groups.subscribe, () => groups.blocked(group));
}

export type ListTile = {
  /** When the picture of the tile began. Without it, and without an open timeline, nobody looks at this camera. */
  liveSince: () => number | undefined;
  timelineOpen: () => boolean;
  /** The camera, its power and the role of the viewer allow it now. */
  allowed: () => boolean;
  read: (signal: AbortSignal) => Promise<Warmup>;
  /** A read began or ended. */
  changed: (updated: boolean) => void;
};

/**
 * Reads the lists of recordings ahead of time, beside the live pictures and one at a time, so that a timeline that opens
 * is full already. The service reads a card only when the list that it keeps is old.
 */
function listReader() {
  const nextAt = new Map<ListTile, number>();
  let reading: { tile: ListTile; abort: AbortController } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt = Infinity;

  function wake(delay: number) {
    const at = performance.now() + delay;
    if (reading || document.hidden || !nextAt.size || at >= wakeAt) return;
    clearTimeout(timer);
    wakeAt = at;
    timer = setTimeout(() => {
      wakeAt = Infinity;
      void next();
    }, delay);
  }

  function readyAt(tile: ListTile, after: number) {
    if (!tile.allowed()) return;
    const since = tile.liveSince();
    if (since === undefined && !tile.timelineOpen()) return;
    return Math.max(after, (since ?? 0) + settledMs);
  }

  async function next() {
    if (reading || document.hidden) return;
    const now = performance.now();
    const waiting = [...nextAt]
      .flatMap(([tile, after]) => {
        const at = readyAt(tile, after);
        return at === undefined ? [] : [{ tile, at, first: tile.timelineOpen() ? 0 : 1 }];
      })
      .sort((a, b) => a.at - b.at);
    const [ready] = waiting.filter(({ at }) => at <= now).sort((a, b) => a.first - b.first || a.at - b.at);
    if (!ready) {
      if (waiting[0]) wake(Math.max(100, waiting[0].at - now));
      return;
    }
    const { tile } = ready;
    const abort = new AbortController();
    reading = { tile, abort };
    tile.changed(false);
    const { updated, retryMs } = await tile.read(abort.signal);
    reading = undefined;
    if (nextAt.has(tile)) {
      nextAt.set(tile, performance.now() + retryMs + Math.random() * 1000);
      tile.changed(updated);
    }
    wake(350);
  }

  return {
    wake,
    reads: (tile: ListTile | undefined) => tile !== undefined && reading?.tile === tile,
    add(tile: ListTile) {
      nextAt.set(tile, 0);
      return () => {
        nextAt.delete(tile);
        if (reading?.tile === tile) reading.abort.abort();
      };
    },
  };
}

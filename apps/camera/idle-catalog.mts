/** Two kinds of background reading. Each does one camera at a time, and never the same camera together.
 * A read that somebody waits for has no lane: it only keeps the others away from its own camera. */
export type IdleLane = 'catalogue' | 'fastVideo';
interface IdleRead {
  group: string;
  lane: IdleLane | undefined;
  controller: AbortController;
  done: Promise<void>;
}

// A background read never queues behind another one. When preempted, it
// retains its slot until the worker exits.
export function idleCatalog() {
  const active = new Set<IdleRead>();
  const find = (matches: (read: IdleRead) => boolean) => [...active].find(matches);
  let closed = false;
  return {
    run(group: string, requester: AbortSignal, read: (signal: AbortSignal) => Promise<void>, lane?: IdleLane) {
      if (
        closed ||
        requester.aborted ||
        find(other => other.group === group || (lane !== undefined && other.lane === lane))
      )
        return;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, requester]);
      const done = Promise.resolve()
        .then(() => read(signal))
        .finally(() => {
          active.delete(entry);
        });
      const entry: IdleRead = { group, lane, controller, done };
      active.add(entry);
      return done;
    },
    /** Ends the read of this camera, or only a read of the given kind, and waits for its worker. */
    preempt(group: string, lane?: IdleLane) {
      const entry = find(read => read.group === group && (!lane || read.lane === lane));
      entry?.controller.abort();
      return entry?.done.catch(() => {});
    },
    async close() {
      closed = true;
      for (const entry of active) entry.controller.abort();
      await Promise.all([...active].map(entry => entry.done.catch(() => {})));
    },
  };
}

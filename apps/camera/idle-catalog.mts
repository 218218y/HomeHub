/** Two kinds of background reading. Each does one camera at a time, and never the same camera together. */
export type IdleLane = 'catalogue' | 'fastVideo';
interface IdleRead {
  group: string;
  lane: IdleLane;
  controller: AbortController;
  done: Promise<void>;
}

// A warming read never queues behind another owner. When preempted, it
// retains its slot until the worker exits and its physical lease is released.
export function idleCatalog() {
  const active = new Set<IdleRead>();
  const find = (matches: (read: IdleRead) => boolean) => [...active].find(matches);
  let closed = false;
  return {
    /** A catalogue is being read. */
    get active() {
      return find(read => read.lane === 'catalogue') !== undefined;
    },
    run(
      group: string,
      requester: AbortSignal,
      read: (signal: AbortSignal) => Promise<void>,
      lane: IdleLane = 'catalogue',
    ) {
      if (closed || requester.aborted || find(other => other.group === group || other.lane === lane)) return;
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
    preempt(group: string) {
      const entry = find(read => read.group === group);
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

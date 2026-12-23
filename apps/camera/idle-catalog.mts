interface IdleRead {
  group: string;
  controller: AbortController;
  done: Promise<void>;
}

// A warming read never queues behind another owner. When preempted, it
// retains its slot until the worker exits and its physical lease is released.
export function idleCatalog() {
  let active: IdleRead | undefined;
  let closed = false;
  return {
    get active() {
      return active !== undefined;
    },
    run(group: string, requester: AbortSignal, read: (signal: AbortSignal) => Promise<void>) {
      if (closed || active || requester.aborted) return;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, requester]);
      const done = Promise.resolve()
        .then(() => read(signal))
        .finally(() => {
          active = undefined;
        });
      active = { group, controller, done };
      return done;
    },
    preempt(group: string) {
      if (active?.group !== group) return;
      active.controller.abort();
      return active.done.catch(() => {});
    },
    close() {
      closed = true;
      active?.controller.abort();
      return active?.done.catch(() => {});
    },
  };
}

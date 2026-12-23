// Keep ownership until the resource confirms that it closed. Close operations
// may run concurrently, and a retry must only act on resources still held.
/** Anything that DEV opened and has to close. */
export type Resource = { close: () => unknown };
export function ownedResources() {
  const active = new Map<string, Resource>();
  return {
    add(label: string, resource: Resource) {
      if (active.has(label)) throw new Error('DEV resource already exists: ' + label);
      active.set(label, resource);
    },
    pending: () => [...active.keys()],
    async close() {
      const attempts = [...active].map(async ([label, resource]) => {
        try {
          await resource.close();
          active.delete(label);
        } catch (error) {
          throw new Error('Could not close ' + label, { cause: error });
        }
      });
      const results = await Promise.allSettled(attempts);
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'DEV shutdown incomplete. Retry Dev.cmd stop.');
    },
  };
}

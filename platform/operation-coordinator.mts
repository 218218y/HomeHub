import { setTimeout as delay } from 'node:timers/promises';

const onlineActions = new Set(['backup', 'backup-auto']);

/** `cause` is for a failure whose own message is not shown: the diagnostics still get its code. */
export function rejected(message: string, cause?: unknown): Error & { expose: true } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { expose: true as const });
}

export class OperationCoordinator {
  readonly #owners = new Map<string, string>();
  readonly #waiting = new Set<string>();
  readonly #held: (component: string) => boolean;
  readonly #devHeld: (component: string) => boolean;
  #closing = false;

  constructor(held: (component: string) => boolean, devHeld: (component: string) => boolean = () => false) {
    this.#held = held;
    this.#devHeld = devHeld;
  }

  #requireAvailable(components: readonly string[], action: string) {
    if (components.some(this.#held)) throw rejected('Restore recovery is required for this component.');
    if (!['dev-lighting-prepare', 'dev-lighting-release'].includes(action) && components.some(this.#devHeld)) {
      throw rejected('Lighting has an active DEV preparation. Release it before maintenance.');
    }
  }

  get closing(): boolean {
    return this.#closing;
  }

  get hasMaintenance(): boolean {
    return [...this.#owners.values()].some(action => action !== 'reconcile');
  }

  inMaintenance(component: string): boolean {
    const owner = this.#owners.get(component);
    return this.#devHeld(component) || (owner !== undefined && owner !== 'reconcile');
  }

  blocksRouting(component: string): boolean {
    const owner = this.#owners.get(component);
    return this.#devHeld(component) || (owner !== undefined && owner !== 'reconcile' && !onlineActions.has(owner));
  }

  onlineMaintenance(component: string): boolean {
    const owner = this.#owners.get(component);
    return owner !== undefined && onlineActions.has(owner);
  }

  canReconcile(component: string): boolean {
    return (
      !this.#closing &&
      !this.#held(component) &&
      !this.#devHeld(component) &&
      !this.#waiting.has(component) &&
      !this.#owners.has(component)
    );
  }

  // A background reconcile is not a reason to disconnect work that only needs the component to be
  // running; maintenance, a waiting operation or a held component is.
  isServing(component: string): boolean {
    const owner = this.#owners.get(component);
    return (
      !this.#closing &&
      !this.#held(component) &&
      !this.#devHeld(component) &&
      !this.#waiting.has(component) &&
      (owner === undefined || owner === 'reconcile')
    );
  }

  async run<T>(components: readonly string[], action: string, task: () => Promise<T>): Promise<T> {
    this.#requireAvailable(components, action);
    if (
      this.#closing ||
      components.some(
        component =>
          this.#waiting.has(component) ||
          (this.#owners.has(component) && (action === 'reconcile' || this.#owners.get(component) !== 'reconcile')),
      )
    ) {
      throw rejected('Component is busy');
    }
    if (components.some(component => this.#owners.has(component))) {
      for (const component of components) this.#waiting.add(component);
      try {
        const deadline = performance.now() + 32000;
        while (
          !this.#closing &&
          !components.some(this.#held) &&
          performance.now() < deadline &&
          components.some(component => this.#owners.has(component))
        )
          await delay(100);
      } finally {
        for (const component of components) this.#waiting.delete(component);
      }
      this.#requireAvailable(components, action);
      if (this.#closing || components.some(component => this.#owners.has(component)))
        throw rejected('Component is busy');
    }
    for (const component of components) this.#owners.set(component, action);
    try {
      return await task();
    } finally {
      for (const component of components) this.#owners.delete(component);
    }
  }

  beginShutdown(): void {
    if (this.#closing || this.hasMaintenance) throw rejected('Component is busy');
    this.#closing = true;
  }

  cancelShutdown(): void {
    this.#closing = false;
  }

  async waitForIdle(timeout = 45000): Promise<void> {
    const deadline = performance.now() + timeout;
    while ((this.#owners.size || this.#waiting.size) && performance.now() < deadline) await delay(100);
    if (this.#owners.size || this.#waiting.size)
      throw rejected('Timed out waiting for component operations to finish.');
  }
}
